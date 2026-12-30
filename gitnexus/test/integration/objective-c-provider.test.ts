import { describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { getEffectiveBufferPoolSize } from '../../src/core/lbug/lbug-config.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { classifyObjectiveCFileContent } from '../../src/core/ingestion/languages/objective-c.js';

const FIXTURE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/objective-c',
);

function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
}

const HEADER = readFixture('SYModuleCaller.h');
const IMPL = readFixture('SYModuleCaller.m');
const MM_IMPL = readFixture('SYModuleBridge.mm');
const PLAIN_C_HEADER = readFixture('SYModuleSupport.h');

const HEADER_V2 = HEADER.replace(
  '- (void)runTask:(NSString *)name completion:(void (^)(BOOL ok))completion;\n@end',
  '- (void)runTask:(NSString *)name completion:(void (^)(BOOL ok))completion;\n- (void)cancelTask;\n@end',
).replace(
  '- (void)traceEvent:(NSString *)name;\n@end',
  '- (void)traceEvent:(NSString *)name;\n- (void)traceDetail:(NSString *)name level:(NSInteger)level;\n@end',
);

const IMPL_V2 = IMPL.replace(
  '[self traceEvent:name];',
  '[self traceEvent:name];\n  [self traceDetail:name level:1];',
).replace(
  '@implementation SYModuleCaller (Tracing)\n- (void)traceEvent:(NSString *)name {}\n@end',
  '@implementation SYModuleCaller (Tracing)\n- (void)traceEvent:(NSString *)name {}\n- (void)traceDetail:(NSString *)name level:(NSInteger)level {}\n@end',
);

function git(repoRoot: string, command: string): void {
  execSync(command, { cwd: repoRoot, stdio: 'pipe' });
}

function gitCommitAll(repoRoot: string, message: string): void {
  git(repoRoot, 'git -c user.name=test -c user.email=t@t -c commit.gpgsign=false add -A');
  git(
    repoRoot,
    `git -c user.name=test -c user.email=t@t -c commit.gpgsign=false commit -q -m "${message}"`,
  );
}

function writeObjectiveCRepo(repoRoot: string, header = HEADER, impl = IMPL): void {
  fs.writeFileSync(path.join(repoRoot, 'SYModuleCaller.h'), header);
  fs.writeFileSync(path.join(repoRoot, 'SYModuleCaller.m'), impl);
  fs.writeFileSync(path.join(repoRoot, 'SYModuleBridge.mm'), MM_IMPL);
  fs.writeFileSync(path.join(repoRoot, 'SYModuleSupport.h'), PLAIN_C_HEADER);
}

function normalizeRows(rows: unknown): unknown[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => {
      const record = row as Record<string, unknown>;
      return {
        uid: record.uid ?? record.id,
        name: record.name,
        filePath: record.filePath,
        kind: record.kind,
      };
    })
    .sort((left, right) =>
      `${left.uid ?? ''}:${left.name ?? ''}:${left.filePath ?? ''}`.localeCompare(
        `${right.uid ?? ''}:${right.name ?? ''}:${right.filePath ?? ''}`,
      ),
    );
}

function normalizeBuckets(value: unknown): Record<string, unknown[]> {
  const record = (value ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, normalizeRows(record[key])]),
  );
}

function normalizeContext(value: unknown): Record<string, unknown> {
  const record = value as Record<string, unknown>;
  const symbol = (record.symbol ?? {}) as Record<string, unknown>;
  return {
    status: record.status,
    symbol: {
      uid: symbol.uid,
      name: symbol.name,
      kind: symbol.kind,
      filePath: symbol.filePath,
    },
    incoming: normalizeBuckets(record.incoming),
    outgoing: normalizeBuckets(record.outgoing),
  };
}

/** Drop analyze-time `indexedAt` so incremental vs force surfaces can compare graph fields. */
function withoutVolatileStaleness(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const staleness = record.staleness;
  if (staleness === undefined || typeof staleness !== 'object' || staleness === null) {
    return record;
  }
  const { indexedAt: _indexedAt, ...stableStaleness } = staleness as Record<string, unknown>;
  return { ...record, staleness: stableStaleness };
}

async function readPersistedObjectiveCSurface(repoRoot: string): Promise<Record<string, unknown>> {
  const backend = new LocalBackend();
  try {
    const classContext = await backend.callTool('context', {
      name: 'SYModuleCaller',
      file_path: 'SYModuleCaller.h',
      repo: repoRoot,
    });
    const runTaskContext = await backend.callTool('context', {
      uid: 'Method:objc:method:objc:class:SYModuleCaller:-:runTask:completion:',
      repo: repoRoot,
    });
    const runProtocolContext = await backend.callTool('context', {
      uid: 'Method:objc:method:objc:class:SYModuleCaller:-:runProtocol:',
      repo: repoRoot,
    });
    const candidateEvidenceId = (
      (
        (runProtocolContext as Record<string, unknown>).outgoing as
          | Record<string, unknown[]>
          | undefined
      )?.uses ?? []
    )
      .map((entry) => (entry as Record<string, unknown>).uid)
      .find(
        (uid): uid is string =>
          typeof uid === 'string' && uid.startsWith('CodeElement:objc:protocol-candidates:'),
      );
    if (candidateEvidenceId === undefined) {
      throw new Error('Persisted protocol candidate evidence was not reachable from context');
    }
    const candidateEvidenceContext = await backend.callTool('context', {
      uid: candidateEvidenceId,
      repo: repoRoot,
    });
    const categoryContext = await backend.callTool('context', {
      uid: 'Category:objc:category:SYModuleCaller:Tracing',
      repo: repoRoot,
    });
    const queryResult = (await backend.callTool('query', {
      search_query: 'SYModuleCaller',
      repo: repoRoot,
      limit: 5,
      include_content: false,
    })) as Record<string, unknown>;
    const protocolAndCategoryResult = await backend.callTool('cypher', {
      query:
        "MATCH (n) WHERE labels(n) IN ['Protocol', 'Category'] " +
        'RETURN n.id AS id, labels(n)[0] AS kind ORDER BY kind, id',
      repo: repoRoot,
    });
    const categoryHostResult = await backend.callTool('cypher', {
      query:
        'MATCH (category:Category)-[r:CodeRelation]->(host:Class) ' +
        "WHERE r.type = 'MEMBER_OF' " +
        'RETURN category.id AS category, host.id AS host',
      repo: repoRoot,
    });
    const protocolCandidateResult = await backend.callTool('cypher', {
      query:
        'MATCH (source:Method)-[sourceRel:CodeRelation]->(e:CodeElement)-[candidateRel:CodeRelation]->(candidate:Method) ' +
        "WHERE sourceRel.type = 'USES' AND candidateRel.type = 'USES' " +
        "AND e.id STARTS WITH 'CodeElement:objc:protocol-candidates:' " +
        'RETURN source.id AS sourceId, candidate.id AS candidateId, candidateRel.reason AS reason ' +
        'ORDER BY sourceId, candidateId',
      repo: repoRoot,
    });
    const unresolvedReasonResult = await backend.callTool('cypher', {
      query:
        'MATCH (source:Method)-[r:CodeRelation]->(e:CodeElement) ' +
        "WHERE r.type = 'USES' AND e.id STARTS WITH 'CodeElement:objc:unresolved:' " +
        'RETURN source.id AS sourceId, e.name AS evidence, r.reason AS reason ' +
        'ORDER BY sourceId, evidence',
      repo: repoRoot,
    });
    return {
      classContext: normalizeContext(classContext),
      runTaskContext: normalizeContext(runTaskContext),
      runProtocolContext: normalizeContext(runProtocolContext),
      candidateEvidenceContext: normalizeContext(candidateEvidenceContext),
      categoryContext: normalizeContext(categoryContext),
      queryDefinitions: normalizeRows(queryResult.definitions),
      protocolAndCategoryResult: withoutVolatileStaleness(protocolAndCategoryResult),
      categoryHostResult: withoutVolatileStaleness(categoryHostResult),
      protocolCandidateResult: withoutVolatileStaleness(protocolCandidateResult),
      unresolvedReasonResult: withoutVolatileStaleness(unresolvedReasonResult),
    };
  } finally {
    await backend.disconnect();
  }
}

async function analyzeObjectiveCRepo(
  repoRoot: string,
  options: { force?: boolean } = {},
): Promise<string[]> {
  const logs: string[] = [];
  const hintlessPool = getEffectiveBufferPoolSize();
  await runFullAnalysis(
    repoRoot,
    {
      force: options.force,
      skipAgentsMd: true,
      skipSkills: true,
      workerPoolSize: 1,
    },
    {
      onProgress: () => undefined,
      onLog: (message) => logs.push(message),
    },
  );
  expect(getEffectiveBufferPoolSize()).toBe(hintlessPool);
  return logs;
}

it('classifies a macro-wrapped Objective-C header by declarations after the marker', () => {
  expect(
    classifyObjectiveCFileContent(
      'RCTBridgeModule.h',
      [
        'RCT_EXTERN_C_BEGIN',
        'typedef struct RCTMethodInfo {',
        '  const char *const jsName;',
        '} RCTMethodInfo;',
        'RCT_EXTERN_C_END',
        '@protocol RCTBridgeModule <NSObject>',
        '- (void)run;',
        '@end',
        '',
      ].join('\n'),
    ),
  ).toBe(true);
});

describe('Objective-C provider persisted index behavior', () => {
  it('drops analyze-time indexedAt from hot-tool staleness so increment vs force can compare', () => {
    expect(
      withoutVolatileStaleness({
        markdown: 'ok',
        row_count: 1,
        staleness: {
          status: 'current',
          lastCommit: 'abc',
          indexedAt: '2026-09-15T00:00:00Z',
          measuredAgainst: 'HEAD',
        },
      }),
    ).toEqual({
      markdown: 'ok',
      row_count: 1,
      staleness: { status: 'current', lastCommit: 'abc', measuredAgainst: 'HEAD' },
    });
  });

  it('surfaces query/context semantics and keeps incremental results aligned with force rebuild', async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-objc-provider-index-'));
    try {
      writeObjectiveCRepo(repoRoot);
      git(repoRoot, 'git init');
      gitCommitAll(repoRoot, 'initial Objective-C fixture');

      await analyzeObjectiveCRepo(repoRoot);
      const initialSurface = await readPersistedObjectiveCSurface(repoRoot);
      const reopenedInitialSurface = await readPersistedObjectiveCSurface(repoRoot);
      expect(reopenedInitialSurface).toEqual(initialSurface);
      expect(initialSurface).toMatchObject({
        classContext: {
          status: 'found',
          symbol: {
            uid: 'Class:objc:class:SYModuleCaller',
            kind: 'Class',
            filePath: 'SYModuleCaller.h',
          },
          incoming: {
            declares: expect.arrayContaining([
              expect.objectContaining({
                uid: expect.stringContaining(
                  'CodeElement:objc:implementation:objc:class:SYModuleCaller:SYModuleCaller.m:',
                ),
                filePath: 'SYModuleCaller.m',
              }),
            ]),
            imports: expect.arrayContaining([
              expect.objectContaining({
                uid: 'File:SYModuleCaller.m',
                filePath: 'SYModuleCaller.m',
              }),
            ]),
            member_of: expect.arrayContaining([
              expect.objectContaining({
                uid: 'Category:objc:category:SYModuleCaller:Tracing',
              }),
            ]),
          },
        },
        categoryContext: {
          outgoing: {
            member_of: expect.arrayContaining([
              expect.objectContaining({ uid: 'Class:objc:class:SYModuleCaller' }),
            ]),
          },
        },
        runProtocolContext: {
          outgoing: {
            uses: expect.arrayContaining([
              expect.objectContaining({
                uid: expect.stringContaining('CodeElement:objc:protocol-candidates:'),
              }),
            ]),
          },
        },
        candidateEvidenceContext: {
          outgoing: {
            uses: expect.arrayContaining([
              expect.objectContaining({
                uid: 'Method:objc:method:objc:class:SYModuleCaller:-:runTask:completion:',
              }),
            ]),
          },
        },
        queryDefinitions: expect.arrayContaining([
          expect.objectContaining({ uid: 'Class:objc:class:SYModuleCaller' }),
          expect.objectContaining({
            uid: expect.stringMatching(/^Method:objc:method:objc:class:SYModuleCaller:/),
          }),
        ]),
        protocolAndCategoryResult: expect.objectContaining({
          markdown: expect.stringContaining('Protocol:objc:protocol:SYModuleRunnable'),
        }),
        categoryHostResult: expect.objectContaining({
          markdown: expect.stringContaining('Category:objc:category:SYModuleCaller:Tracing'),
        }),
        protocolCandidateResult: expect.objectContaining({
          markdown: expect.stringContaining(
            'objc-protocol-candidate: SYModuleRunnable runTask:completion:',
          ),
        }),
        unresolvedReasonResult: expect.objectContaining({
          markdown: expect.stringContaining('objc-message: unresolved: id receiver is dynamic'),
        }),
      });

      writeObjectiveCRepo(repoRoot, HEADER_V2, IMPL_V2);
      gitCommitAll(repoRoot, 'change Objective-C declarations and implementations');
      const incrementalLogs = await analyzeObjectiveCRepo(repoRoot);
      expect(incrementalLogs).toContainEqual(expect.stringContaining('Incremental: changed='));
      const incrementalSurface = await readPersistedObjectiveCSurface(repoRoot);

      await analyzeObjectiveCRepo(repoRoot, { force: true });
      const forceSurface = await readPersistedObjectiveCSurface(repoRoot);
      expect(incrementalSurface).toEqual(forceSurface);
      expect(forceSurface).toMatchObject({
        classContext: {
          outgoing: {
            has_method: expect.arrayContaining([
              expect.objectContaining({
                uid: 'Method:objc:method:objc:category:SYModuleCaller:Tracing:-:traceDetail:level:',
              }),
            ]),
          },
        },
        runTaskContext: {
          outgoing: {
            calls: expect.arrayContaining([
              expect.objectContaining({
                uid: 'Method:objc:method:objc:category:SYModuleCaller:Tracing:-:traceDetail:level:',
              }),
            ]),
          },
        },
      });
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  }, 180000);
});
