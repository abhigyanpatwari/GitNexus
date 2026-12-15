import { describe, expect, it } from 'vitest';
import { useFixture } from './helpers.js';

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
        '};',
        'export function outside() { return service; }',
      ].join('\n'),
    },
    { skipDerivedGraphPhases: true, workerPoolSize: 1 },
  );

  const edges = () =>
    [...result().graph.iterRelationshipsByType('CALLS')]
      .filter((edge) => edge.sourceId.includes('service.js:'))
      .map((edge) => `${edge.sourceId} -> ${edge.targetId}`);

  it('links this.method() in an object-literal method to the literal own method', () => {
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
});
