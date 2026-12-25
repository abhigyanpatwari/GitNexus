import assert from 'node:assert/strict';
import { describe, it, useFixture } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

export function checkStaticFields(file: string) {
  describe('class field methods in ' + file, () => {
    const functions = file.endsWith('.js')
      ? `/** @this {Target} */ regular = function () { return this.trace(); };
  static explicit = /** @this {Target} */ function () { return this.trace(); };
  ambiguous = /** @this {Base | Target} */ function () { return this.trace(); };`
      : `regular: (this: Target) => void = function () { return this.trace(); };
  static explicit = function (this: Target) { return this.trace(); };
  ambiguous = function (this: Base | Target) { return this.trace(); };`;
    const files = {
      [file]: `class Base {
  static trace() {}
  trace() {}
}
class Pair extends Base {
  static static = () => super.trace();
  static = () => super.trace();
  static ['open'] = (value => this.static());
  ['open'] = (() => this.static());
  static only = () => this.open(1);
  ${functions}
  static detached = function () { return this.trace(); };
  wrongSide() { this.only(); }
  static wrongSideToo() { this.regular(); }
  static data = { value: this.only() };
  static Nested = class Nested {};
  static abstract = async => async;
  override = async () => 1;
}
class Target { trace() {} }`,
    };
    const owners: Array<string | undefined> = [];
    const otherMembers: Array<[string, string | undefined]> = [];
    const result = useFixture('static-callable-fields', files, {
      workerPoolSize: 1,
      skipDerivedGraphPhases: true,
      onScopeResolved({ parsedFiles }) {
        for (const def of parsedFiles[0].localDefs) {
          if (!def.qualifiedName?.startsWith('Pair.')) continue;
          if (def.type === 'Method') owners.push(def.ownerId);
          else otherMembers.push([def.nodeId, def.ownerId]);
        }
      },
    });

    it('publishes each callable once with its own source position, owner and static flag', () => {
      const { graph, scopeExtractionFailures } = result();
      assert.deepEqual(scopeExtractionFailures, []);
      const owner = 'def:' + file + '#5:0:Class:Pair';
      assert.deepEqual(owners, Array(13).fill(owner));
      assert.deepEqual(otherMembers, [
        ['def:' + file + '#17:2:Property:data', owner],
        ['def:' + file + '#18:2:Property:Nested', owner],
        ['def:' + file + '#18:18:Class:Nested', owner],
      ]);
      assert.ok(graph.getNode('Class:' + file + ':Pair.Nested@17:18'));
      const members = [...graph.iterRelationshipsByType('HAS_METHOD')]
        .filter((edge) => edge.sourceId === 'Class:' + file + ':Pair')
        .map((edge) => {
          const node = graph.getNode(edge.targetId);
          assert.ok(node && node.properties.startLine !== undefined);
          const { startLine, name, isStatic, parameterCount } = node.properties;
          return [startLine + 1, name, isStatic, parameterCount] as const;
        })
        .sort(([a], [b]) => a - b);
      assert.deepEqual(members, [
        [6, 'static', true, 0],
        [7, 'static', false, 0],
        [8, 'open', true, 1],
        [9, 'open', false, 0],
        [10, 'only', true, 0],
        [11, 'regular', false, 0],
        [12, 'explicit', true, 0],
        [13, 'ambiguous', false, 0],
        [14, 'detached', true, 0],
        [15, 'wrongSide', false, 0],
        [16, 'wrongSideToo', true, 0],
        [19, 'abstract', true, 1],
        [20, 'override', false, 0],
      ]);
      const ordinary = graph.getNode('Method:' + file + ':Pair.abstract')?.properties;
      const asynchronous = graph.getNode('Method:' + file + ':Pair.override')?.properties;
      assert.equal(ordinary?.isAbstract, false);
      assert.equal(ordinary?.isAsync, undefined);
      assert.equal(asynchronous?.isOverride, undefined);
      assert.equal(asynchronous?.isAsync, true);
    });

    it('preserves caller and target sides on replay and rejects dynamic or wrong-side receivers', async () => {
      const method = 'Method:' + file + ':';
      await assertCachedCalls(files, [
        'Class:' + file + ':Pair -> ' + method + 'Pair.only',
        method + 'Pair.static#0@6:2 -> ' + method + 'Base.trace#0@2:2',
        method + 'Pair.static#0@7:2 -> ' + method + 'Base.trace#0@3:2',
        method + 'Pair.open#1@8:2 -> ' + method + 'Pair.static#0@6:2',
        method + 'Pair.open#0@9:2 -> ' + method + 'Pair.static#0@7:2',
        method + 'Pair.only -> ' + method + 'Pair.open#1@8:2',
        method + 'Pair.regular -> ' + method + 'Target.trace#0',
        method + 'Pair.explicit -> ' + method + 'Target.trace#0',
      ]);
    });
  });
}
