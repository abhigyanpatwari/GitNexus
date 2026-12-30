import { describe, it, expect, mock, runPipelineFromRepo } from '../../../support/fixtures.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TransitionalScopeTree } from '../../../../../dist/storage/scope-index-store.js';
const dart = `class User { void save() {} }
class Admin { void save() {} }
class Service { User getUser() => User(); }
void probe(Service svc) { svc.getUser().save(); }
`;
describe('hoisted receiver review regressions', () => {
  it('Dart preserves exact edges after the disk seal', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-hoisted-disk-'));
    const store = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-hoisted-store-'));
    const previous = process.env.GITNEXUS_DISK_SCOPE_INDEX;
    const seal = mock.method(TransitionalScopeTree.prototype, 'seal');
    try {
      await fs.writeFile(path.join(root, 'models.dart'), dart);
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
  }, 120000);

  it('does not confuse a tear-off invocation with its return value call', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-dart-tearoff-'));
    try {
      await fs.writeFile(
        path.join(root, 'models.dart'),
        `class Admin { void save() {} }
class User { Admin call() => Admin(); void save() {} }
class Service { User getUser() => User(); }
void probe(Service svc) { svc.getUser.call().save(); }
void probeControl(User user) { user.save(); }
void probeDirect(Service svc) { svc.getUser().call().save(); }
`,
      );
      const result = await runPipelineFromRepo(root, () => {}, {});
      const savesFrom = (name: string) =>
        [...result.graph.iterRelationships()]
          .filter(
            (e) =>
              e.type === 'CALLS' &&
              result.graph.getNode(e.sourceId)?.properties.name === name &&
              e.targetId.includes('.save'),
          )
          .map((e) => e.targetId);
      // The tear-off's call invokes getUser. If its flow is recovered, only User.save is valid.
      for (const target of savesFrom('probe')) {
        expect(target).toBe('Method:models.dart:User.save#0');
      }
      expect(savesFrom('probeControl')).toEqual(['Method:models.dart:User.save#0']);
      // An explicit getUser() does produce a User, so .call() here must return Admin.
      expect(savesFrom('probeDirect')).toEqual(['Method:models.dart:Admin.save#0']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 120000);
});
