import assert from 'node:assert/strict';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { describe, it, useFixture } from '../../../support/fixtures.js';

for (const file of ['chain.js', 'chain.ts']) {
  describe('super member dispatch in ' + file, () => {
    const result = useFixture(
      'super-receiver-side',
      {
        [file]: `export {};
class Root {
  run() {}
  static other() {}
}
class Parent extends Root {
  static run() {}
  other() {}
  both() {}
  static both() {}
}
class Child extends Parent {
  call() { super.run(); }
  static callOther() { super.other(); }
  callBoth() { super.both(); }
  static callBothStatic() { super.both(); }
  arrow() { return () => super.run(); }
  static staticArrow() { return () => super.other(); }
}`,
      },
      { workerPoolSize: 1 },
    );

    it('continues to the grandparent when the nearer member is on the opposite side', () => {
      const { graph } = result();
      assert.deepEqual([...graph.iterRelationshipsByType('METHOD_OVERRIDES')], []);
      const line = (id: string) => {
        const start = graph.getNode(id)?.properties.startLine;
        assert.ok(start !== undefined, 'Missing declaration line for ' + id);
        return start + 1;
      };
      const calls = [...graph.iterRelationshipsByType('CALLS')].map((edge) => [
        line(edge.sourceId),
        line(edge.targetId),
      ]);
      const rootRun = 3;
      const rootStaticOther = 4;
      const parentBoth = 9;
      const parentStaticBoth = 10;
      assert.deepEqual(
        calls.sort((a, b) => a[0] - b[0]),
        [
          [13, rootRun],
          [14, rootStaticOther],
          [15, parentBoth],
          [16, parentStaticBoth],
          [17, rootRun],
          [18, rootStaticOther],
        ],
      );
    });

    it('replays the return class of the selected base method without using a local namesake', async () => {
      const base = file.replace('chain', 'base');
      await assertCachedCalls(
        {
          [base]: `class Result { done() {} }
class Other { done() {} }
export class Root {
  build() { return new Other(); }
  static build() { return new Result(); }
  done() {}
}`,
          [file]: `import { Root } from './base.js';
class Result { done() {} }
class Child extends Root {
  direct() { super.build().done(); }
  static assigned() { const v = super.build(); v.done(); }
}`,
        },
        [
          `Method:${base}:Root.build#0@4:2 -> Class:${base}:Other`,
          `Method:${base}:Root.build#0@5:2 -> Class:${base}:Result`,
          `Method:${file}:Child.direct#0 -> Method:${base}:Root.build#0@4:2`,
          `Method:${file}:Child.direct#0 -> Method:${base}:Other.done#0`,
          `Method:${file}:Child.assigned#0 -> Method:${base}:Root.build#0@5:2`,
          `Method:${file}:Child.assigned#0 -> Method:${base}:Result.done#0`,
        ],
      );
    });
  });

  describe('uncertain constructed results in ' + file, () => {
    const result = useFixture('constructor-boundaries', {
      [file]: `export {};
class Good { done() {} }
class Alternate { done() {} }
class Quoted { 'constructor'() { return new Alternate(); } done() {} }
class Escaped { c\\u006fnstructor() { return new Alternate(); } done() {} }
class Root {
  build() { return new Good(); }
  shadow(Good) { return new Good(); }
  quoted() { return new Quoted(); }
  escaped() { return new Escaped(); }
  async task() { return new Good(); }
  *wrapped() { return new Good(); }
  mixed(flag) { return flag ? new Good() : new Alternate(); }
  done() {}
}
class Child extends Root {
  positive() { super.build().done(); }
  unknown(value) { super.shadow(value).done(); }
  a() { super.quoted().done(); }
  b() { super.escaped().done(); }
  c() { super.task().done(); }
  d() { super.wrapped().done(); }
  e(flag) { super.mixed(flag).done(); }
}
${
  file.endsWith('.ts')
    ? `
function replace() { return () => new Alternate(); }
class Decorated {
  @replace /* decorator is a sibling of the method */
  build() { return new Good(); }
}
class Extended extends Decorated { access() { super.build().done(); } }`
    : ''
}`,
    });

    it('retains inner calls but declines replaced, wrapped or ambiguous results', () => {
      const { graph } = result();
      const calls = [...graph.iterRelationshipsByType('CALLS')];
      const method = (name: string, arity = 0) => `Method:${file}:${name}#${arity}`;
      const dispatch = calls
        .filter(
          (edge) =>
            edge.targetId.startsWith(`Method:${file}:Root.`) ||
            edge.targetId.startsWith(`Method:${file}:Decorated.`),
        )
        .map(({ sourceId, targetId }) => [sourceId, targetId]);
      assert.deepEqual(
        dispatch.sort(),
        [
          [method('Child.positive'), method('Root.build')],
          [method('Child.unknown', 1), method('Root.shadow', 1)],
          [method('Child.a'), method('Root.quoted')],
          [method('Child.b'), method('Root.escaped')],
          [method('Child.c'), method('Root.task')],
          [method('Child.d'), method('Root.wrapped')],
          [method('Child.e', 1), method('Root.mixed', 1)],
          ...(file.endsWith('.ts') ? [[method('Extended.access'), method('Decorated.build')]] : []),
        ].sort(),
      );
      assert.deepEqual(
        calls
          .filter((edge) => edge.targetId.endsWith('.done#0'))
          .map((edge) => [edge.sourceId, edge.targetId]),
        [[`Method:${file}:Child.positive#0`, `Method:${file}:Good.done#0`]],
      );
    });
  });
}
