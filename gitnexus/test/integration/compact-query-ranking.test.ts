import { describe, expect, it } from 'vitest';
import { collectCompactPromotions } from '../../src/mcp/local/compact-query-ranking.js';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';

function hit(type: 'File' | 'Function' | 'Class', filePath: string, name: string) {
  return {
    type,
    filePath,
    name,
    nodeId: type === 'File' ? `File:${filePath}` : `${type}:${filePath}:${name}`,
    startLine: 0,
  };
}

type Hit = ReturnType<typeof hit>;

function edge(source: Hit, type: string, target: Hit, reason = ''): string {
  return `
    MATCH (source:${source.type} {id: '${source.nodeId}'}),
          (target:${target.type} {id: '${target.nodeId}'})
    CREATE (source)-[:CodeRelation {type: '${type}', confidence: 1, reason: '${reason}'}]->(target)
  `;
}

const fast = hit('Class', 'fast_router.py', 'FastDispatchRouter');
const anotherFast = hit('Class', fast.filePath, 'AnotherFastRouter');
const slow = hit('Class', 'slow_router.py', 'SlowDispatchRouter');
const base = hit('Class', 'shared_base.py', 'SharedBase');
const unrelated = hit('Class', 'unrelated_base.py', 'UnrelatedBase');

const readme = hit('File', 'README.md', 'README.md');
const consumer = hit('File', 'consumer.ts', 'consumer.ts');
const main = hit('File', 'main.ts', 'main.ts');
const launch = hit('Function', main.filePath, 'launch');
const alternativeRoot = hit('File', 'worker.ts', 'worker.ts');
const unlinkedRoot = hit('File', 'unlinked.ts', 'unlinked.ts');
const engine = hit('File', 'engine.ts', 'engine.ts');
const model = hit('Function', engine.filePath, 'configureBatchModel');
const trainer = hit('File', 'trainer.ts', 'trainer.ts');
const train = hit('Function', trainer.filePath, 'trainBatchModel');
const jobs = hit('File', 'jobs.ts', 'jobs.ts');
const schedule = hit('Function', jobs.filePath, 'scheduleTrainingBatch');
const utils = hit('File', 'utils.ts', 'utils.ts');
const log = hit('Function', utils.filePath, 'logTraining');
const barrel = hit('File', 'index.ts', 'index.ts');
const store = hit('File', 'store.ts', 'store.ts');
const load = hit('Function', store.filePath, 'loadBatchModel');
const unused = hit('File', 'unused.ts', 'unused.ts');
const missingImport = hit('Function', 'notes.ts', 'recordTrainingBatch');
const notes = hit('File', missingImport.filePath, 'notes.ts');

const seed = [
  fast,
  anotherFast,
  slow,
  base,
  unrelated,
  readme,
  consumer,
  main,
  launch,
  alternativeRoot,
  unlinkedRoot,
  engine,
  model,
  trainer,
  train,
  jobs,
  schedule,
  utils,
  log,
  barrel,
  store,
  load,
  unused,
  missingImport,
  notes,
].map(
  ({ type, nodeId, filePath, name, startLine }) =>
    `CREATE (:${type} {id: '${nodeId}', filePath: '${filePath}', name: '${name}'${type === 'File' ? '' : `, startLine: ${startLine}`}})`,
);

seed.push(
  edge(fast, 'EXTENDS', base),
  edge(anotherFast, 'EXTENDS', base),
  edge(slow, 'EXTENDS', base),
  edge(readme, 'IMPORTS', main, 'markdown-link'),
  edge(consumer, 'IMPORTS', main, 'import-resolved (type-only)'),
  edge(consumer, 'IMPORTS', main, 'import-resolved (deferred)'),
  edge(main, 'CALLS', launch, 'local-call'),
  edge(main, 'IMPORTS', utils),
  edge(launch, 'CALLS', log, 'import-resolved'),
  edge(main, 'IMPORTS', engine),
  // The graph targets the declaration even when the source uses an alias.
  edge(launch, 'CALLS', model, 'import-resolved'),
  edge(main, 'IMPORTS', trainer),
  edge(launch, 'CALLS', train, 'import-resolved'),
  edge(main, 'IMPORTS', jobs),
  edge(main, 'CALLS', schedule, 'import-resolved'),
  edge(main, 'IMPORTS', barrel),
  edge(barrel, 'IMPORTS', store, 're-export'),
  edge(launch, 'CALLS', load, 'import-resolved'),
  edge(main, 'IMPORTS', unused),
  edge(launch, 'CALLS', missingImport, 'import-resolved'),
  edge(alternativeRoot, 'CALLS', schedule, 'import-resolved'),
  edge(alternativeRoot, 'IMPORTS', jobs),
  edge(unlinkedRoot, 'CALLS', schedule, 'global-name-fallback'),
);

const broad = 'training batch model';

withTestLbugDB(
  'compact-query-ranking',
  (handle) => {
    describe('shared base candidates', () => {
      it('finds the base shared across distinct matched files', async () => {
        const result = await collectCompactPromotions(handle.repoId, 'dispatch router', [
          unrelated,
          fast,
          anotherFast,
          slow,
          base,
        ]);
        expect(result).toEqual({ base: base.filePath, imports: [] });
      });

      it('requires distinct derived files and the exact lexical base', async () => {
        for (const lexical of [
          [fast, anotherFast, base, unrelated],
          [fast, slow, unrelated],
        ]) {
          expect(
            await collectCompactPromotions(handle.repoId, 'dispatch router', lexical),
          ).toBeUndefined();
        }
      });
    });

    describe('entry import candidates', () => {
      it('accepts the entry despite incoming documentation, type-only and deferred links', async () => {
        const result = await collectCompactPromotions(handle.repoId, broad, [
          main,
          utils,
          engine,
          trainer,
          jobs,
          unlinkedRoot,
        ]);
        expect(result?.imports).toEqual([engine.filePath, trainer.filePath, jobs.filePath]);
      });

      it('abstains with competing roots and for a narrow symbol query', async () => {
        expect(
          await collectCompactPromotions(handle.repoId, broad, [
            main,
            engine,
            alternativeRoot,
            jobs,
          ]),
        ).toBeUndefined();
        expect(
          await collectCompactPromotions(handle.repoId, 'training_batch_model', [main, engine]),
        ).toBeUndefined();
      });

      it('abstains for re-export hops, common utilities, and incomplete graph links', async () => {
        expect(
          await collectCompactPromotions(handle.repoId, broad, [
            main,
            utils,
            barrel,
            store,
            unused,
            notes,
          ]),
        ).toBeUndefined();
        expect(
          await collectCompactPromotions(handle.repoId, broad, [engine, unlinkedRoot]),
        ).toBeUndefined();
      });

      it('collects shared base and import evidence from the same handle', async () => {
        const result = await collectCompactPromotions(handle.repoId, broad, [
          fast,
          slow,
          base,
          main,
          engine,
          trainer,
        ]);
        expect(result).toEqual({
          base: base.filePath,
          imports: [engine.filePath, trainer.filePath],
        });
      });
    });
  },
  { seed, poolAdapter: true },
);
