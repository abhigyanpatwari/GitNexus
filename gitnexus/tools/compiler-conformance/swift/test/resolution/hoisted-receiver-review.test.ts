import { describe, it, expect, mock } from '../../../support/fixtures.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';
import { TransitionalScopeTree } from '../../../../../dist/storage/scope-index-store.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);
const swift = `class User { func save() {} }
class Admin { func save() {} }
class Service { func getUser() -> User { return User() } }
func probe(svc: Service) { svc.getUser().save() }
`;
describe('hoisted receiver review regressions', () => {
  for (const [label, file, source, available] of [
    ['Swift', 'Models.swift', swift, swiftAvailable],
  ] as const) {
    it.skipIf(!available)(
      `${label} preserves exact edges after the disk seal`,
      async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-hoisted-disk-'));
        const store = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-hoisted-store-'));
        const previous = process.env.GITNEXUS_DISK_SCOPE_INDEX;
        const seal = mock.method(TransitionalScopeTree.prototype, 'seal');
        try {
          await fs.writeFile(path.join(root, file), source);
          const outputs: string[][] = [];
          for (const disk of [false, true]) {
            process.env.GITNEXUS_DISK_SCOPE_INDEX = disk ? '1' : '0';
            seal.mock.resetCalls();
            const result = await runPipelineFromRepo(root, () => {}, {
              parsedFileStorePath: path.join(store, disk ? 'disk' : 'resident'),
            });
            expect(seal.mock.callCount()).toBe(disk ? 1 : 0);
            const calls = [...result.graph.iterRelationships()]
              .filter(
                (e) =>
                  e.type === 'CALLS' &&
                  result.graph.getNode(e.sourceId)?.properties.name === 'probe' &&
                  result.graph.getNode(e.targetId)?.properties.name === 'save',
              )
              .map((e) => e.targetId)
              .sort();
            expect(calls).toHaveLength(1);
            expect(calls[0]).toContain('User.save');
            outputs.push(calls);
          }
          expect(outputs[1]).toEqual(outputs[0]);
        } finally {
          seal.mock.restore();
          if (previous === undefined) delete process.env.GITNEXUS_DISK_SCOPE_INDEX;
          else process.env.GITNEXUS_DISK_SCOPE_INDEX = previous;
          await fs.rm(root, { recursive: true, force: true });
          await fs.rm(store, { recursive: true, force: true });
        }
      },
      120000,
    );
  }
  it.skipIf(!swiftAvailable)(
    'does not borrow a nearer overload return for an inherited call',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-swift-inherited-overload-'));
      try {
        await fs.writeFile(
          path.join(root, 'Models.swift'),
          `class User { func save() {} }
class Admin { func save() {} }
class Base { func getUser() -> User { return User() } }
class Child: Base { func getUser(_ id: Int) -> Admin { return Admin() } }
func probe(svc: Child) { svc.getUser().save() }
func probeBound(svc: Child) { let user = svc.getUser(); user.save() }
func probeControl(user: User) { user.save() }
`,
        );
        const result = await runPipelineFromRepo(root, () => {}, {});
        // Check owner precision while intermediate argument evidence is limited.
        const saveCalls = [...result.graph.iterRelationships()].filter(
          (e) =>
            e.type === 'CALLS' &&
            ['probe', 'probeBound'].includes(
              result.graph.getNode(e.sourceId)?.properties.name ?? '',
            ) &&
            e.targetId.includes('.save'),
        );
        for (const call of saveCalls) {
          expect(call.targetId).toBe('Function:Models.swift:User.save#0');
        }
        // This supported call checks fixture-local resolution, not completeness
        // of the primary calls or coverage of every selective primary-path loss.
        const controlCalls = [...result.graph.iterRelationships()]
          .filter(
            (e) =>
              e.type === 'CALLS' &&
              result.graph.getNode(e.sourceId)?.properties.name === 'probeControl' &&
              e.targetId.includes('.save'),
          )
          .map((e) => e.targetId)
          .sort();
        expect(controlCalls).toEqual(['Function:Models.swift:User.save#0']);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
    120000,
  );
});
