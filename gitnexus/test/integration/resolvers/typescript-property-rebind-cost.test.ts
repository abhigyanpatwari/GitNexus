import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ParsedFile } from 'gitnexus-shared';
import { expect, it, vi } from 'vitest';
import { referenceEdgeKey } from '../../../src/core/ingestion/scope-resolution/graph-bridge/edges.js';
import * as dispatch from '../../../src/core/ingestion/scope-resolution/passes/property-dispatch.js';
import { getRelationships, runPipelineFromRepo, writeFixtureRepo } from './helpers.js';

// Count reads of production ParsedFile ranges at the pass boundary. Counting
// coordinates, rather than elapsed time, makes a per-call scan reproducible on CI.
async function measureReplacementLookups(kind: string) {
  const emit = dispatch.emitPropertyDispatchCalls;
  let reads = 0;
  const watch = (file: ParsedFile): ParsedFile => ({
    ...file,
    propertyOwnerResets: file.propertyOwnerResets?.map(({ declaration, write }) => ({
      declaration,
      write: new Proxy(write, {
        get(target, coordinate: keyof typeof write) {
          reads++;
          return target[coordinate];
        },
      }),
    })),
  });
  const spy = vi
    .spyOn(dispatch, 'emitPropertyDispatchCalls')
    .mockImplementation((graph, scopes, files, ...rest) =>
      emit(graph, scopes, files.map(watch), ...rest),
    );
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-rebind-cost-'));
  try {
    const costs: number[] = [];
    for (const n of [32, 128]) {
      const replacement = kind === 'var' ? 'var box = {};' : 'box = {};';
      const line = `box.old = stale; ${replacement} box.old(); box.live = current; box.live();`;
      const body = Array<string>(n).fill(line);
      writeFixtureRepo(directory, {
        'case.ts': [
          'function stale() {} function current() {}',
          `export function run() { ${kind} box: any = {};`,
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
      costs.push(reads);
    }
    expect(costs[1]).toBeLessThanOrEqual(4 * costs[0] + 32);
  } finally {
    spy.mockRestore();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

it.each(['let', 'var'])(
  'bounds %s receiver replacement lookups across fourfold source growth',
  measureReplacementLookups,
  60_000,
);
