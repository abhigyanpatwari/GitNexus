import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ParsedFile, Range } from 'gitnexus-shared';
import {
  expect,
  it,
  mock,
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
} from '../../../support/fixtures.js';
import { referenceEdgeKey } from '../../../../../dist/core/ingestion/scope-resolution/graph-bridge/edges.js';
import * as dispatch from '../../../../../dist/core/ingestion/scope-resolution/passes/property-dispatch.js';

const spy = mock.fn(dispatch.emitPropertyDispatchCalls);
mock.module(
  new URL(
    '../../../../../dist/core/ingestion/scope-resolution/passes/property-dispatch.js',
    import.meta.url,
  ),
  {
    namedExports: { ...dispatch, emitPropertyDispatchCalls: spy },
  },
);

// Count reads of production ParsedFile ranges at the pass boundary. Counting
// coordinates, rather than elapsed time, makes a per-call scan reproducible on CI.
async function measureDispatchLookups(kind: string) {
  const emit = dispatch.emitPropertyDispatchCalls;
  let reads = 0;
  const countReads = (range: Range) =>
    new Proxy(range, {
      get(target, coordinate: keyof Range) {
        reads++;
        return target[coordinate];
      },
    });
  const watch = (file: ParsedFile): ParsedFile =>
    kind === 'shared'
      ? {
          ...file,
          referenceSites: file.referenceSites.map((site) =>
            site.kind === 'value-ref' ? { ...site, atRange: countReads(site.atRange) } : site,
          ),
        }
      : {
          ...file,
          propertyOwnerResets: file.propertyOwnerResets?.map(({ declaration, write }) => ({
            declaration,
            write: countReads(write),
          })),
        };
  spy.mock.mockImplementation((graph, scopes, files, ...rest) =>
    emit(graph, scopes, files.map(watch), ...rest),
  );
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-rebind-cost-'));
  try {
    let previousReads: number | undefined;
    for (const n of [32, 64, 128, 256]) {
      const replacement = kind === 'var' ? 'var box = {};' : 'box = {};';
      const line =
        kind === 'shared'
          ? 'box.live = current; box.live(); box.live = stale;'
          : `box.old = stale; ${replacement} box.old(); box.live = current; box.live();`;
      const body = Array<string>(n).fill(line);
      writeFixtureRepo(directory, {
        'case.ts': [
          'function stale() {} function current() {}',
          kind === 'shared'
            ? 'export function run(box: any) {'
            : `export function run() { ${kind} box: any = {};`,
          ...body,
          '}',
        ].join('\n'),
      });
      reads = 0;
      const result = await runPipelineFromRepo(directory, () => {}, { workerPoolSize: 1 });
      const calls = getRelationships(result, 'CALLS').filter((edge) => edge.source === 'run');
      expect(calls.map((edge) => edge.target)).toEqual(Array(n).fill('current'));
      const { sourceId, targetId } = calls[0].rel;
      const startCol = line.indexOf('box.live()');
      const expected = body.map(
        (_, i) =>
          'rel:' +
          referenceEdgeKey('CALLS', sourceId, targetId, {
            kind: 'call',
            atRange: {
              startLine: i + 3,
              endLine: i + 3,
              startCol,
              endCol: startCol + 'box.live()'.length,
            },
          }),
      );
      expect(new Set(calls.map((edge) => edge.rel.id))).toEqual(new Set(expected));
      expect(reads).toBeGreaterThan(0);
      // Allow implementation changes while excluding a scan of all n resets at every call.
      expect(reads).toBeLessThan(48 * n);
      if (previousReads !== undefined) expect(reads).toBeLessThanOrEqual(2 * previousReads + 16);
      previousReads = reads;
    }
  } finally {
    spy.mock.restore();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

it.each(['let', 'var', 'shared'])(
  'bounds %s receiver lookups at each doubling of source size',
  measureDispatchLookups,
  60_000,
);
