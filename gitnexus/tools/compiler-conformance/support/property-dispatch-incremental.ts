import fs from 'node:fs/promises';
import path from 'node:path';
import { closeLbug, executeQuery, initLbug } from '../../../dist/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../../dist/core/run-analyze.js';
import { getStoragePaths, loadMeta } from '../../../dist/storage/repo-manager.js';
import {
  CALLBACKS,
  makeRepo,
  OPTIONS,
  stubIsolatedStorage,
} from '../../../test/helpers/incremental-resolution.js';
import { createTempDir } from '../../../test/helpers/test-db.js';
import { expect, it, restoreEnv, stubEnv } from './fixtures.js';

const limit = 'GITNEXUS_MAX_PROPERTY_DISPATCH_EDGES_PER_KEY';
const registry = `export function first() {}
export function second() {}
export const one = { run: first };
export const two = { run: second };
`;

async function withDispatchRepo(check: (root: string) => Promise<void>) {
  const temp = await createTempDir();
  try {
    const root = await fs.realpath(temp.dbPath);
    stubIsolatedStorage(root, stubEnv);
    stubEnv('GITNEXUS_MAX_PROPERTY_DISPATCH_FANOUT', '32');
    await check(root);
  } finally {
    try {
      await closeLbug();
    } finally {
      restoreEnv();
      await temp.cleanup();
    }
  }
}

async function readEdges(repo: string, expectedCalls: number) {
  await initLbug(getStoragePaths(repo).lbugPath, { skipFts: true });
  try {
    const edges = await executeQuery(
      'MATCH (a)-[r:CodeRelation]->(b) WHERE r.reason IN ' +
        "['property-dispatch', 'scope-resolution: value-ref'] " +
        'RETURN a.name AS source, b.name AS target, r.type AS type ' +
        'ORDER BY source, target, type',
    );
    expect(edges.filter((edge) => edge.type === 'CALLS')).toHaveLength(expectedCalls);
    expect(edges.filter((edge) => edge.type === 'USES')).toHaveLength(2);
    return edges;
  } finally {
    await closeLbug();
  }
}

/** A change in one caller can remove or restore edges from an unchanged caller. */
export function registerIncrementalBudgetCases(extension: 'ts' | 'js') {
  it(
    `updates unchanged callers when a property key crosses the budget (${extension})`,
    () =>
      withDispatchRepo(async (root) => {
        stubEnv(limit, '5');
        const repo = path.join(root, 'incremental');
        const coldRepo = path.join(root, 'cold');
        const left = (count: number) =>
          `export function left(provider) { ${'provider.run(); '.repeat(count)} }\n`;
        const files: Record<string, string> = {
          [`registry.${extension}`]: registry,
          [`right.${extension}`]: 'export function right(provider) { provider.run(); }\n',
          [`left.${extension}`]: left(1),
        };
        // Keep the edit small enough to exercise selective writeback.
        for (let i = 0; i < 12; i++)
          files[`independent-${i}.${extension}`] =
            `export function standalone${i}() { return ${i}; }\n`;
        await makeRepo(repo, files);
        await makeRepo(coldRepo, files);

        const steps = [
          [1, 4],
          [2, 0],
          [1, 4],
        ] as const;
        for (const [step, [count, expectedCalls]] of steps.entries()) {
          for (const target of [repo, coldRepo])
            await fs.writeFile(path.join(target, `left.${extension}`), left(count));
          const result = await runFullAnalysis(repo, OPTIONS, CALLBACKS);
          if (step > 0) {
            expect(result.incrementalStats).toMatchObject({
              changedFiles: 1,
              writeMode: 'incremental',
            });
          }
          await runFullAnalysis(
            coldRepo,
            { ...OPTIONS, force: true, useParseCache: false },
            CALLBACKS,
          );
          const cold = await readEdges(coldRepo, expectedCalls);
          expect(await readEdges(repo, expectedCalls)).toEqual(cold);
        }
      }),
    180_000,
  );
}

export function registerBudgetChange() {
  it(
    'rebuilds an unchanged repository when the effective budget changes',
    () =>
      withDispatchRepo(async (root) => {
        const repo = path.join(root, 'budget-change');
        await makeRepo(repo, {
          'registry.ts': registry,
          'caller.ts': 'export function caller(provider) { provider.run(); }\n',
        });
        const steps = [
          [undefined, 2],
          ['1', 0],
          ['2', 2],
          [undefined, 2],
        ] as const;
        for (const [step, [budget, expectedCalls]] of steps.entries()) {
          stubEnv(limit, budget);
          const result = await runFullAnalysis(repo, OPTIONS, CALLBACKS);
          expect(result.alreadyUpToDate).not.toBe(true);
          if (step > 0) expect(result.rebuildReasons).toContain('property-dispatch-budget');
          const storage = getStoragePaths(repo);
          expect((await loadMeta(path.dirname(storage.metaPath)))?.propertyDispatchBudget).toBe(
            budget === undefined ? null : Number(budget),
          );
          await readEdges(repo, expectedCalls);
          expect((await runFullAnalysis(repo, OPTIONS, CALLBACKS)).alreadyUpToDate).toBe(true);
        }
      }),
    180_000,
  );
}
