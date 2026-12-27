/**
 * Direct unit tests for `synthesizeCallableFlowCaptures` — the shared
 * AST-walking capture synthesizer behind every language's
 * `*_CALLABLE_CAPTURE_OPTIONS` block (#2522 review: the 1,100-line producer
 * had no test naming it; only downstream consumers were covered).
 *
 * Runs over the JavaScript grammar with a minimal options object so the
 * assertions pin the SYNTHESIZER's semantics (assignment forms, member
 * paths, subscripts, formals, produced-value guards), not any language's
 * option tuning.
 */

import { describe, it, expect } from 'vitest';
import { synthesizeCallableFlowCaptures } from '../../../src/core/ingestion/utils/callable-flow-captures.js';
import { indexNamedTree } from '../../../src/core/ingestion/utils/named-tree.js';
import { getJsParser } from '../../../src/core/ingestion/languages/javascript/query.js';
import { getTreeSitterBufferSize } from '../../../src/core/ingestion/constants.js';
import { parseSourceSafe } from '../../../src/core/tree-sitter/safe-parse.js';

const OPTIONS = {
  functionNodeTypes: new Set(['function_declaration', 'arrow_function', 'function_expression']),
  callNodeTypes: new Set(['call_expression']),
  parameterListNodeTypes: new Set(['formal_parameters', 'arguments']),
  parameterNodeTypes: new Set(['identifier', 'rest_pattern', 'assignment_pattern']),
  bindingNodeTypes: new Set(['variable_declarator']),
  assignmentNodeTypes: new Set(['assignment_expression']),
  identifierNodeTypes: new Set(['identifier', 'property_identifier']),
} as const;

function factsFor(src: string): Array<Record<string, string>> {
  const tree = getJsParser().parse(src, undefined, { bufferSize: getTreeSitterBufferSize(src) });
  if (tree === null) throw new Error('parse failed');
  return synthesizeCallableFlowCaptures(tree.rootNode, OPTIONS).map((match) => {
    const out: Record<string, string> = {};
    for (const [tag, cap] of Object.entries(match)) {
      if (cap !== undefined) out[tag] = cap.text;
    }
    return out;
  });
}

function byTag(facts: Array<Record<string, string>>, tag: string): Array<Record<string, string>> {
  return facts.filter((fact) => fact[tag] !== undefined);
}

describe('synthesizeCallableFlowCaptures (shared synthesizer, #2522)', () => {
  it('preserves callable facts and their order when the tree is already indexed', () => {
    const { rootNode } = parseSourceSafe(
      getJsParser(),
      `
      function run(fn) { return fn(); }
      const handler = () => { const next = run; next(handler); };
      run(handler);
    `,
    );
    const direct = synthesizeCallableFlowCaptures(rootNode, OPTIONS);
    expect(direct.length).toBeGreaterThan(0);
    expect(synthesizeCallableFlowCaptures(indexNamedTree(rootNode), OPTIONS)).toEqual(direct);
  });

  it('emits a seed for a declared-function initializer and an invoke at the call through it', () => {
    const facts = factsFor('function target() {}\nconst h = target;\nh(1);\n');
    expect(byTag(facts, '@callable-flow.seed')).toMatchObject([
      {
        '@callable-flow.destination': 'h',
        '@callable-flow.target-name': 'target',
      },
    ]);
    expect(byTag(facts, '@callable-flow.invoke')).toMatchObject([
      {
        '@callable-flow.callee': 'h',
        '@callable-flow.invocation-kind': 'indirect',
        '@callable-flow.arity': '1',
      },
    ]);
  });

  it('emits one formal fact per parameter with its index', () => {
    const facts = factsFor('function take(a, b) {}\n');
    expect(byTag(facts, '@callable-flow.formal')).toMatchObject([
      { '@callable-flow.binding': 'a', '@callable-flow.parameter-index': '0' },
      { '@callable-flow.binding': 'b', '@callable-flow.parameter-index': '1' },
    ]);
  });

  it('emits an argument fact for a function passed by name', () => {
    const facts = factsFor('function target() {}\nfunction wire(cb) { cb(); }\nwire(target);\n');
    expect(byTag(facts, '@callable-flow.argument')).toMatchObject([
      { '@callable-flow.source': 'target', '@callable-flow.parameter-index': '0' },
    ]);
  });

  it('binds subscripted destinations and callees to the container, not the index (#2522 fix)', () => {
    const facts = factsFor(
      'function target() {}\nfunction entry(i) {\n  const tbl = [];\n  tbl[i] = target;\n  tbl[i]();\n}\n',
    );
    expect(byTag(facts, '@callable-flow.seed')).toMatchObject([
      { '@callable-flow.destination': 'tbl', '@callable-flow.target-name': 'target' },
    ]);
    expect(byTag(facts, '@callable-flow.invoke')).toMatchObject([
      { '@callable-flow.callee': 'tbl' },
    ]);
  });

  it('emits a member-call invoke only when the member cell has a visible store (#2522 fix)', () => {
    const stored = factsFor('function target() {}\nfunction go(o) { o.run = target; o.run(); }\n');
    expect(byTag(stored, '@callable-flow.invoke')).toMatchObject([
      { '@callable-flow.callee': 'run' },
    ]);

    const unstored = factsFor('function go(map) { map.get("x"); }\n');
    expect(byTag(unstored, '@callable-flow.invoke')).toEqual([]);
  });

  it('keeps callbacks on an opaque receiver without invoking a same-name lexical binding', () => {
    const facts = factsFor(`function target(cb) { cb(); }
function run(cb, key, table) {
  const save = target;
  this.save(cb);
  'x'.save(cb);
  table[key](cb);
  save(cb);
}`);
    expect(
      byTag(facts, '@callable-flow.argument').map((fact) => [
        fact['@callable-flow.argument'],
        fact['@callable-flow.source'],
      ]),
    ).toEqual([
      ['this.save(cb)', 'cb'],
      ["'x'.save(cb)", 'cb'],
      ['table[key](cb)', 'cb'],
      ['save(cb)', 'cb'],
    ]);
    expect(
      byTag(facts, '@callable-flow.invoke').map((fact) => fact['@callable-flow.invoke']),
    ).toEqual(['cb()', 'table[key](cb)', 'save(cb)']);
  });

  it('treats call results as produced values, not callable designators', () => {
    const facts = factsFor('function make() {}\nconst h = make();\n');
    expect(byTag(facts, '@callable-flow.seed')).toEqual([]);
    expect(byTag(facts, '@callable-flow.copy')).toEqual([]);
  });

  it('suppresses bare-name sources entirely under bareNamesAreCalls (#2522 Ruby fix)', () => {
    const src = 'function target() {}\nconst h = target;\n';
    const withDefault = factsFor(src);
    expect(byTag(withDefault, '@callable-flow.seed')).toHaveLength(1);

    const tree = getJsParser().parse(src);
    if (tree === null) throw new Error('parse failed');
    const suppressed = synthesizeCallableFlowCaptures(tree.rootNode, {
      ...OPTIONS,
      bareNamesAreCalls: true,
    });
    expect(suppressed.filter((match) => match['@callable-flow.seed'] !== undefined)).toEqual([]);
  });

  it('expands a 10000-operand `||` chain and keeps its callable and formal operands (#3354 review)', () => {
    // Each `||` nests one level deeper, so the expansion used to recurse once
    // per operand (stack overflow near 8000) and walk each leaf's full depth.
    // The formal `w` sits at the deepest leaf: its visibility still has to be
    // found through the enclosing function, 10000 levels up.
    const operands = Array.from({ length: 10000 }, (_, i) => `w === "k${i}"`);
    operands.splice(5000, 0, 'target');
    operands.unshift('w');
    const facts = factsFor(
      `function target() {}\nfunction isKw(w) {\n  const f = ${operands.join(' || ')};\n  f();\n}\n`,
    );
    expect(byTag(facts, '@callable-flow.seed')).toMatchObject([
      { '@callable-flow.destination': 'f', '@callable-flow.target-name': 'target' },
    ]);
    expect(byTag(facts, '@callable-flow.copy')).toMatchObject([
      { '@callable-flow.destination': 'f', '@callable-flow.source': 'w' },
    ]);
    expect(byTag(facts, '@callable-flow.invoke')).toMatchObject([{ '@callable-flow.callee': 'f' }]);
  });

  it.each([
    ['f(v)(2)', 'function f(x) { return x; }\nfunction caller(v) { f(v)(2); }\n'],
    ['f(v)(v)', 'function f(x) { return x; }\nfunction caller(v) { f(v)(v); }\n'],
    ['f(v + 1)(2)', 'function f(x) { return x; }\nfunction caller(v) { f(v + 1)(2); }\n'],
  ])(
    'does not treat the outer callee of %s as an indirect invoke of the inner argument (#4739)',
    (_label, src) => {
      const facts = factsFor(src);
      expect(byTag(facts, '@callable-flow.invoke')).toEqual([]);
    },
  );

  it('still emits an indirect invoke through a callback parameter (#4739)', () => {
    const facts = factsFor('function target() {}\nfunction caller(fn) { fn(2); }\n');
    expect(byTag(facts, '@callable-flow.invoke')).toMatchObject([
      {
        '@callable-flow.callee': 'fn',
        '@callable-flow.invocation-kind': 'indirect',
        '@callable-flow.arity': '1',
      },
    ]);
  });

  it('still emits an indirect invoke through an assigned value binding (#4739)', () => {
    const facts = factsFor('function target() {}\nconst fn = target;\nfn(2);\n');
    expect(byTag(facts, '@callable-flow.invoke')).toMatchObject([
      { '@callable-flow.callee': 'fn', '@callable-flow.invocation-kind': 'indirect' },
    ]);
  });

  it('does not emit an invoke for an unstored member call obj.fn(2) (#4739)', () => {
    const facts = factsFor('function caller(obj) { obj.fn(2); }\n');
    expect(byTag(facts, '@callable-flow.invoke')).toEqual([]);
  });
});
