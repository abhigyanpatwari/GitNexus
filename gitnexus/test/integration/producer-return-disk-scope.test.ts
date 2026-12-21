import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { TransitionalScopeTree } from '../../src/storage/scope-index-store.js';

describe('producer return facts after the disk scope seal', () => {
  it.each([false, true])(
    'resolves qualified C# awaits in the producer scope (disk = %s)',
    async (disk) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'csharp-await-'));
      const root = path.join(dir, 'src');
      const seal = vi.spyOn(TransitionalScopeTree.prototype, 'seal');
      vi.stubEnv('GITNEXUS_DISK_SCOPE_INDEX', disk ? '1' : '0');
      try {
        await fs.mkdir(root);
        await fs.writeFile(
          path.join(root, 'Entry.cs'),
          `using System.Threading.Tasks;
using Models = Other;
public class Row { public void Render() {} }
public class Caller {
    public async Task Inline(Table t) { (await t.Load()).Render(); }
    public async Task Local(Table t) { var row = await t.Load(); row.Render(); }
    public async Task Escaped(Table t) { (await t.Find()).Render(); }
    public async Task Global(Table t) { (await t.LoadGlobal()).Render(); }
    public async Task GlobalLocal(Table t) { var row = await t.FindGlobal(); row.Render(); }
    public async Task Alias(Table t) { (await t.Fetch()).Render(); }
    public async Task Missing(Table t) { (await t.Absent()).Render(); }
    public async Task MissingLocal(Table t) { var row = await t.Absent(); row.Render(); }
    public async Task Ambiguous(Table t, dynamic key) { var row = await t.Choose(key); row.Render(); }
}`,
        );
        await fs.writeFile(
          path.join(root, 'Table.cs'),
          `using System.Threading.Tasks;
using Models = Vendor;
public class Table {
    public Task<Vendor.Row> Load() => null;
    public ValueTask<Models.@Row> Find() => default;
    public global::System.Threading.Tasks.Task<Vendor.Row> LoadGlobal() => null;
    public global::System.Threading.Tasks.ValueTask<Vendor.Row> FindGlobal() => default;
    public Task<Models.Row> Fetch() => null;
    public Task<Missing.Row> Absent() => null;
    public Task<Vendor.Row> Choose(int key) => null;
    public Task<Other.Row> Choose(string key) => null;
}`,
        );
        for (const name of ['Other', 'Vendor']) {
          await fs.writeFile(
            path.join(root, `${name}.cs`),
            `namespace ${name} { public class Row { public void Render() {} } }`,
          );
        }
        const { graph } = await runPipelineFromRepo(root, () => {}, {
          parsedFileStorePath: path.join(dir, 'store'),
        });
        expect(seal).toHaveBeenCalledTimes(disk ? 1 : 0);
        const calls = [...graph.iterRelationships()]
          .filter((edge) => edge.type === 'CALLS' && edge.targetId.includes('.Render#'))
          .map((edge) => [edge.sourceId, edge.targetId])
          .sort();
        expect(calls).toEqual(
          ['Alias', 'Escaped', 'Global', 'GlobalLocal', 'Inline', 'Local'].map((caller) => [
            `Method:Entry.cs:Caller.${caller}#1`,
            'Method:Vendor.cs:Row.Render#0',
          ]),
        );
      } finally {
        seal.mockRestore();
        vi.unstubAllEnvs();
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
    120000,
  );

  it.each([
    ['cold unannotated factory', 'def make():\n    pass\n\ndef caller():\n    make().m()\n'],
    [
      'annotated factory with a competing method',
      'class Product:\n    def save(self): pass\nclass OtherProduct:\n    def save(self): pass\ndef make() -> Product:\n    return Product()\ndef caller():\n    make().save()\n',
    ],
  ])(
    '%s matches resident resolution',
    async (name, source) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'producer-return-repo-'));
      const store = await fs.mkdtemp(path.join(os.tmpdir(), 'producer-return-store-'));
      const previous = process.env.GITNEXUS_DISK_SCOPE_INDEX;
      const seal = vi.spyOn(TransitionalScopeTree.prototype, 'seal');
      const outcomes: string[][] = [];
      try {
        await fs.writeFile(path.join(root, 'factory.py'), source);
        for (const disk of [false, true]) {
          process.env.GITNEXUS_DISK_SCOPE_INDEX = disk ? '1' : '0';
          seal.mockClear();
          const result = await runPipelineFromRepo(root, () => {}, {
            parsedFileStorePath: path.join(store, disk ? 'disk' : 'resident'),
          });
          expect(seal).toHaveBeenCalledTimes(disk ? 1 : 0);
          const edges = [...result.graph.iterRelationships()];
          outcomes.push(
            edges
              .filter((edge) => ['CALLS', 'ACCESSES', 'IMPORTS'].includes(edge.type))
              .map((edge) => `${edge.type}:${edge.sourceId}->${edge.targetId}:${edge.reason ?? ''}`)
              .sort(),
          );
          if (name.startsWith('annotated')) {
            const product = [...result.graph.iterNodes()].find(
              (node) => node.label === 'Class' && node.properties.name === 'Product',
            );
            const methods = new Set(
              edges
                .filter((edge) => edge.type === 'HAS_METHOD' && edge.sourceId === product?.id)
                .map((edge) => edge.targetId),
            );
            const targets = edges
              .filter(
                (edge) =>
                  edge.type === 'CALLS' &&
                  result.graph.getNode(edge.sourceId)?.properties.name === 'caller' &&
                  result.graph.getNode(edge.targetId)?.properties.name === 'save',
              )
              .map((edge) => edge.targetId);
            expect(targets).toHaveLength(1);
            expect(methods.has(targets[0]!)).toBe(true);
          }
        }
        expect(outcomes[1]).toEqual(outcomes[0]);
      } finally {
        seal.mockRestore();
        if (previous === undefined) delete process.env.GITNEXUS_DISK_SCOPE_INDEX;
        else process.env.GITNEXUS_DISK_SCOPE_INDEX = previous;
        await fs.rm(root, { recursive: true, force: true });
        await fs.rm(store, { recursive: true, force: true });
      }
    },
    120000,
  );
});
