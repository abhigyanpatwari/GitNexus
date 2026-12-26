import {
  createCallableFixtures,
  callableCallSiteLines,
  callsFrom,
} from '../../../../../test/helpers/callable-value-flow.js';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import {
  describe,
  expect,
  it,
  getRelationships,
  runPipelineFromRepo,
} from '../../../support/fixtures.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadParseCache,
  saveParseCache,
  type ParseCache,
} from '../../../../../dist/storage/parse-cache.js';
import {
  getDurableParsedFileDir,
  pruneAndSaveDurableParsedFileStore,
} from '../../../../../dist/storage/parsedfile-store.js';

const parseIdentity = await runtimeParseIdentity();

const { runSource, runSources } = createCallableFixtures(runPipelineFromRepo);

describe('callable value flow', () => {
  it('resolves TypeScript callable assignment, copy, and actual-to-formal invocation', async () => {
    const result = await runSource(
      'ts',
      `
function target(): void {}
function invoke(callback: () => void): void { callback(); }
function outer(cb: () => void): void { invoke(cb); }

const first = target;
const second = first;
second();
outer(second);
`,
    );

    expect(callsFrom(result, 'main.ts')).toEqual(
      expect.arrayContaining([
        { target: 'target', reason: 'callable-value-flow' },
        expect.objectContaining({ target: 'outer' }),
      ]),
    );
    expect(callsFrom(result, 'invoke')).toContainEqual({
      target: 'target',
      reason: 'callable-value-flow',
    });
  }, 60_000);

  it('propagates an argument when its indirect callee resolves later', async () => {
    const result = await runSource(
      'ts',
      `
function action(): void {}
function invoke(fn: () => void): void { fn(); }
function forward(run: (fn: () => void) => void, effect: () => void): void {
  run(effect);
}
function entry(): void { forward(invoke, action); }
`,
    );

    expect(callsFrom(result, 'forward')).toEqual([
      { target: 'invoke', reason: 'callable-value-flow' },
    ]);
    expect(callsFrom(result, 'invoke')).toEqual([
      { target: 'action', reason: 'callable-value-flow' },
    ]);
  }, 30_000);

  it('propagates an imported callable through a cross-file wrapper without selecting a decoy', async () => {
    const result = await runSources({
      'target.ts': `export function target(): void {}`,
      'decoy.ts': `export function target(): void {}`,
      'wrapper.ts': `
export function invoke(callback: () => void): void {
  callback();
}
`,
      'main.ts': `
import { target } from './target';
import { invoke } from './wrapper';
const assigned = target;
invoke(assigned);
`,
    });

    const edge = getRelationships(result, 'CALLS').find(
      (candidate) =>
        candidate.source === 'invoke' &&
        candidate.target === 'target' &&
        candidate.rel.reason === 'callable-value-flow',
    );
    expect(edge).toBeDefined();
    expect(edge!.sourceFilePath).toBe('wrapper.ts');
    expect(edge!.targetFilePath).toBe('target.ts');
    expect(
      getRelationships(result, 'CALLS').some(
        (candidate) => candidate.source === 'invoke' && candidate.targetFilePath === 'decoy.ts',
      ),
    ).toBe(false);
  }, 60_000);

  it('resolves a bound method assigned to a variable and passed into a wrapper', async () => {
    const result = await runSource(
      'ts',
      `
class Worker {
  run(): void {}
}
class Decoy {
  run(): void {}
}
function invoke(callback: () => void): void { callback(); }
const worker = new Worker();
const assigned = worker.run;
invoke(assigned);
`,
    );

    const edge = getRelationships(result, 'CALLS').find(
      (candidate) =>
        candidate.source === 'invoke' &&
        candidate.target === 'run' &&
        candidate.rel.reason === 'callable-value-flow',
    );
    expect(edge).toBeDefined();
    expect(edge!.targetLabel).toBe('Method');
    expect(edge!.rel.targetId).toContain('Worker.run');
  }, 60_000);

  it('does not reinterpret call results passed as arguments as callable designators', async () => {
    const result = await runSource(
      'ts',
      `
function target(): void {}
function factory(): () => void { return target; }
function invoke(callback: () => void): void { callback(); }
invoke(factory());
`,
    );

    expect(callableCallSiteLines(result, 'invoke', 'target')).toEqual([]);
    expect(callableCallSiteLines(result, 'invoke', 'factory')).toEqual([]);
  }, 60_000);

  it('keeps a direct call outside a nested same-name callable binding on ordinary resolution', async () => {
    const result = await runSource(
      'ts',
      `
function target(): void {}
function replacement(): void {}
function entry(): void {
  target();
  {
    const target = replacement;
    target();
  }
}
`,
    );

    expect(
      getRelationships(result, 'CALLS').some(
        (edge) => edge.source === 'entry' && edge.target === 'target',
      ),
    ).toBe(true);
    expect(callableCallSiteLines(result, 'entry', 'replacement')).toEqual([8]);
  }, 60_000);

  it('terminates copy cycles and preserves the reachable callable target', async () => {
    const result = await runSource(
      'ts',
      `
function target(): void {}
let first = target;
let second = first;
first = second;
second = first;
second();
`,
    );

    expect(callsFrom(result, 'main.ts')).toContainEqual({
      target: 'target',
      reason: 'callable-value-flow',
    });
  }, 60_000);

  it('does not treat a callable invocation result as the callable itself', async () => {
    const result = await runSource(
      'ts',
      `
function target(): number { return 1; }
const value = target();
value();
`,
    );

    expect(callsFrom(result, 'main.ts')).not.toContainEqual({
      target: 'target',
      reason: 'callable-value-flow',
    });
  }, 60_000);

  it('replays identical callable-flow semantics from the durable warm parse cache', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-callable-warm-repo-'));
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-callable-warm-store-'));
    try {
      fs.writeFileSync(
        path.join(root, 'main.ts'),
        `
function target(): void {}
function invoke(callback: () => void): void { callback(); }
const assigned = target;
invoke(assigned);
`,
        'utf8',
      );
      const coldCache: ParseCache = {
        identity: parseIdentity,
        entries: new Map(),
        usedKeys: new Set(),
        storagePath: storage,
        writeStoragePath: storage,
        onDiskKeys: new Set(),
      };
      const cold = await runPipelineFromRepo(root, () => {}, {
        skipGraphPhases: true,
        parseCache: coldCache,
      });
      const savedKeys = await saveParseCache(storage, coldCache);
      await pruneAndSaveDurableParsedFileStore(
        getDurableParsedFileDir(storage),
        parseIdentity.base,
        new Set(savedKeys),
      );
      const warmCache = await loadParseCache(storage, parseIdentity, storage);
      const warm = await runPipelineFromRepo(root, () => {}, {
        skipGraphPhases: true,
        parseCache: warmCache,
      });
      const project = (result: Awaited<ReturnType<typeof runSource>>) =>
        getRelationships(result, 'CALLS')
          .filter((edge) => edge.rel.reason === 'callable-value-flow')
          .map(
            (edge) =>
              `${edge.sourceFilePath}:${edge.source}->${edge.targetFilePath}:${edge.target}`,
          )
          .sort();
      expect(project(warm)).toEqual(project(cold));
      expect(project(warm)).toEqual(['main.ts:invoke->main.ts:target']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(storage, { recursive: true, force: true });
    }
  }, 120_000);

  it('keeps normal/PDG targets identical and stamps calleeIds at the indirect invocation', async () => {
    const source = `
function target(): void {}
function invoke(callback: () => void): void { callback(); }
const assigned = target;
invoke(assigned);
`;
    const normal = await runSource('ts', source);
    const pdg = await runSource('ts', source, { pdg: true });
    const project = (result: Awaited<ReturnType<typeof runSource>>) =>
      callsFrom(result, 'invoke')
        .filter((edge) => edge.reason === 'callable-value-flow')
        .map((edge) => edge.target)
        .sort();
    expect(project(pdg)).toEqual(project(normal));
    expect(project(pdg)).toEqual(['target']);

    const matchingBlocks: Array<Record<string, unknown>> = [];
    pdg.graph.forEachNode((node) => {
      if (
        node.label === 'BasicBlock' &&
        typeof node.properties.text === 'string' &&
        node.properties.text.includes('callback()')
      ) {
        matchingBlocks.push(node.properties);
      }
    });
    expect(matchingBlocks).not.toHaveLength(0);
    expect(
      matchingBlocks.some(
        (properties) =>
          typeof properties.calleeIds === 'string' && properties.calleeIds.includes('target'),
      ),
    ).toBe(true);
  }, 90_000);
});
