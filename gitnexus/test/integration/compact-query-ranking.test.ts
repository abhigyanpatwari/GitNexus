import { describe, expect, it } from 'vitest';
import { rankCompactQueryFiles } from '../../src/mcp/local/compact-query-ranking.js';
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

const firstThree = [
  { filePath: fast.filePath, name: 'route', startLine: 9 },
  { filePath: slow.filePath, name: 'route', startLine: 6 },
  { filePath: 'direct.ts', name: 'direct', startLine: 1 },
];
const direct = [
  firstThree[0],
  { filePath: fast.filePath, name: 'otherMatch' },
  ...firstThree.slice(1),
  { filePath: 'fourth.ts' },
  { filePath: 'fifth.ts' },
  { filePath: 'sixth.ts' },
];
const broad = 'training batch model';

withTestLbugDB(
  'compact-query-ranking',
  (handle) => {
    describe('shared base candidates', () => {
      it('keeps the direct prefix and promotes the one base shared across distinct files', async () => {
        const result = await rankCompactQueryFiles(handle.repoId, 'dispatch router', 5, direct, [
          unrelated,
          fast,
          anotherFast,
          slow,
          base,
        ]);
        expect(result).toEqual([
          ...firstThree,
          { filePath: base.filePath, name: base.name, startLine: 1 },
          { filePath: 'fourth.ts' },
        ]);
      });

      it('requires distinct derived files and the exact lexical base', async () => {
        for (const lexical of [
          [fast, anotherFast, base, unrelated],
          [fast, slow, unrelated],
        ]) {
          expect(
            await rankCompactQueryFiles(handle.repoId, 'dispatch router', 5, direct, lexical),
          ).toBeUndefined();
        }
      });
    });

    describe('entry import candidates', () => {
      it('keeps the first three files and uses at most two direct, relevant resolved imports', async () => {
        const result = await rankCompactQueryFiles(handle.repoId, broad, 20, direct, [
          main,
          utils,
          engine,
          trainer,
          jobs,
          unlinkedRoot,
        ]);
        expect(result).toEqual([
          ...firstThree,
          { filePath: engine.filePath, name: model.name, startLine: 1 },
          { filePath: trainer.filePath, name: train.name, startLine: 1 },
          ...direct.slice(4),
        ]);
      });

      it('abstains with competing roots and for a narrow symbol query', async () => {
        expect(
          await rankCompactQueryFiles(handle.repoId, broad, 5, direct, [
            main,
            engine,
            alternativeRoot,
            jobs,
          ]),
        ).toBeUndefined();
        expect(
          await rankCompactQueryFiles(handle.repoId, 'training_batch_model', 5, direct, [
            main,
            engine,
          ]),
        ).toBeUndefined();
      });

      it('abstains for re-export hops, common utilities, and incomplete graph links', async () => {
        expect(
          await rankCompactQueryFiles(handle.repoId, broad, 5, direct, [
            main,
            utils,
            barrel,
            store,
            unused,
            notes,
          ]),
        ).toBeUndefined();
        expect(
          await rankCompactQueryFiles(handle.repoId, broad, 5, direct, [engine, unlinkedRoot]),
        ).toBeUndefined();
      });

      it('shares the two available slots with a shared base', async () => {
        const result = await rankCompactQueryFiles(handle.repoId, broad, 5, direct, [
          fast,
          slow,
          base,
          main,
          engine,
          trainer,
        ]);
        expect(result?.map((hit) => hit.filePath)).toEqual([
          ...firstThree.map((hit) => hit.filePath),
          base.filePath,
          engine.filePath,
        ]);
      });
    });
  },
  { seed, poolAdapter: true },
);
