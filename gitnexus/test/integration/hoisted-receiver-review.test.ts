import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { TransitionalScopeTree } from '../../src/storage/scope-index-store.js';
import {
  isLanguageAvailable,
  loadParser,
  loadLanguage,
} from '../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../src/config/supported-languages.js';
let dartAvailable = isLanguageAvailable(SupportedLanguages.Dart);
if (dartAvailable) {
  try {
    await loadParser();
    await loadLanguage(SupportedLanguages.Dart);
  } catch {
    dartAvailable = false;
  }
}
const dart = `class User { void save() {} }
class Admin { void save() {} }
class Service { User getUser() => User(); }
void probe(Service svc) { svc.getUser().save(); }
`;
describe('hoisted receiver review regressions', () => {
  for (const [label, file, source, available] of [
    ['Dart', 'models.dart', dart, dartAvailable],
  ] as const) {
    it.skipIf(!available)(
      `${label} preserves exact edges after the disk seal`,
      async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-hoisted-disk-'));
        const store = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-hoisted-store-'));
        const previous = process.env.GITNEXUS_DISK_SCOPE_INDEX;
        const seal = vi.spyOn(TransitionalScopeTree.prototype, 'seal');
        try {
          await fs.writeFile(path.join(root, file), source);
          const outputs: string[][] = [];
          for (const disk of [false, true]) {
            process.env.GITNEXUS_DISK_SCOPE_INDEX = disk ? '1' : '0';
            seal.mockClear();
            const result = await runPipelineFromRepo(root, () => {}, {
              parsedFileStorePath: path.join(store, disk ? 'disk' : 'resident'),
            });
            expect(seal).toHaveBeenCalledTimes(disk ? 1 : 0);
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
          seal.mockRestore();
          if (previous === undefined) delete process.env.GITNEXUS_DISK_SCOPE_INDEX;
          else process.env.GITNEXUS_DISK_SCOPE_INDEX = previous;
          await fs.rm(root, { recursive: true, force: true });
          await fs.rm(store, { recursive: true, force: true });
        }
      },
      120000,
    );
  }
  it.skipIf(!dartAvailable)(
    'does not confuse a tear-off invocation with its return value call',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-dart-tearoff-'));
      try {
        await fs.writeFile(
          path.join(root, 'models.dart'),
          `class Admin { void save() {} }
class User { Admin call() => Admin(); void save() {} }
class Service { User getUser() => User(); }
void probe(Service svc) { svc.getUser.call().save(); }
void probeControl(User user) { user.save(); }
`,
        );
        const result = await runPipelineFromRepo(root, () => {}, {});
        const saveCalls = [...result.graph.iterRelationships()].filter(
          (e) =>
            e.type === 'CALLS' &&
            result.graph.getNode(e.sourceId)?.properties.name === 'probe' &&
            e.targetId.includes('.save'),
        );
        // Check owner precision; callable-return flow is not modeled yet.
        for (const call of saveCalls) {
          expect(call.targetId).toBe('Method:models.dart:User.save#0');
        }
        // This supported call checks fixture-local resolution, not completeness
        // of the primary call or coverage of every selective primary-path loss.
        const controlCalls = [...result.graph.iterRelationships()]
          .filter(
            (e) =>
              e.type === 'CALLS' &&
              result.graph.getNode(e.sourceId)?.properties.name === 'probeControl' &&
              e.targetId.includes('.save'),
          )
          .map((e) => e.targetId)
          .sort();
        expect(controlCalls).toEqual(['Method:models.dart:User.save#0']);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
    120000,
  );
});
