import { describe, expect, it, useFixture } from '../../../support/fixtures.js';

// `this` inside a method of `const o = { ... }` is `o` at runtime (node: `o.run()` calls
// `o.helper`, never the unrelated `helper`-keyed function in registry.js).
describe('JavaScript object-literal `this` calls', () => {
  const result = useFixture(
    'js-object-literal-this',
    {
      'registry.js': [
        'function unrelated() {}',
        'export const registry = { helper: unrelated };',
        'registry.helper();',
      ].join('\n'),
      'service.js': [
        'const service = {',
        '  helper() {},',
        '  fnHelper: function () {},',
        '  run() { this.helper(); },',
        '  runFn: function () { this.fnHelper(); },',
        '  runArrow() { const go = () => this.helper(); go(); },',
        '  runShadow() { const service = {}; this.helper(); },',
        '};',
        'export function outside() { return service; }',
      ].join('\n'),
      'class.js': [
        'export class Example {',
        '  helper() {}',
        '  runMixed(other) { this.helper(); other.helper(); }',
        '  runShadow() { const Example = { shadowed() {} }; this.shadowed(); }',
        '}',
      ].join('\n'),
      'compact.js': [
        'const other = { label() {} };',
        'export const object = { label() {}, run() { const object = other; this.label(); } };',
      ].join('\n'),
    },
    { skipDerivedGraphPhases: true, workerPoolSize: 1 },
  );

  const edges = () =>
    [...result().graph.iterRelationshipsByType('CALLS')]
      .filter((edge) => edge.sourceId.includes('service.js:'))
      .map((edge) => `${edge.sourceId} -> ${edge.targetId}`);

  it('links this.method() to the method on its own object literal', () => {
    expect(edges()).toContain(
      'Method:service.js:service.run#0 -> Method:service.js:service.helper#0',
    );
  });

  it('does not link this.method() to a same-named function registered on another object', () => {
    expect(edges().filter((edge) => edge.includes('unrelated'))).toEqual([]);
  });

  it('keeps field-based dispatch for a call through a registered property', () => {
    const registryEdges = [...result().graph.iterRelationshipsByType('CALLS')].map(
      (edge) => `${edge.sourceId} -> ${edge.targetId}`,
    );
    expect(registryEdges).toContain('File:registry.js -> Function:registry.js:unrelated');
  });

  it('links this.method() from a function-expression property and a nested arrow', () => {
    const all = edges();
    expect(all.some((e) => e.includes('runFn') && e.includes('fnHelper'))).toBe(true);
    expect(all.some((e) => e.includes('runArrow') && e.endsWith('service.helper#0'))).toBe(true);
  });

  it('uses the declaration of the object even if a local shadows its name', () => {
    expect(edges()).toContain(
      'Method:service.js:service.runShadow#0 -> Method:service.js:service.helper#0',
    );
    const calls = [...result().graph.iterRelationshipsByType('CALLS')].filter(
      (edge) => edge.sourceId === 'Method:compact.js:object.run#0',
    );
    expect(calls.map((edge) => edge.targetId)).toEqual(['Method:compact.js:object.label#0']);
  });

  it('keeps a class receiver separate from a local with the class name', () => {
    const calls = [...result().graph.iterRelationshipsByType('CALLS')];
    expect(calls.filter((edge) => edge.sourceId === 'Method:class.js:Example.runShadow#0')).toEqual(
      [],
    );
  });

  it('only dispatches the unresolved call when a caller uses the same key twice', () => {
    const calls = [...result().graph.iterRelationshipsByType('CALLS')].filter(
      (edge) => edge.sourceId === 'Method:class.js:Example.runMixed#1',
    );
    expect(calls.map((edge) => edge.targetId).sort()).toEqual([
      'Function:registry.js:unrelated',
      'Method:class.js:Example.helper#0',
    ]);
  });
});
