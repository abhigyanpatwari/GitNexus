import Parser from 'tree-sitter';
import { expect, it, vi } from 'vitest';
import { typescriptProvider } from '../../src/core/ingestion/languages/typescript.js';
import {
  getTsParser,
  getTsScopeQuery,
  getTsScopeQueryForTree,
} from '../../src/core/ingestion/languages/typescript/query.js';
import { TYPESCRIPT_QUERIES } from '../../src/core/ingestion/tree-sitter-queries.js';

// Pattern numbers change when rules are omitted. Both consumers read ordered capture groups.
function captures(query: Parser.Query, root: Parser.SyntaxNode) {
  return query.matches(root).map((match) =>
    match.captures.map(({ name, node }) => ({
      name,
      type: node.type,
      text: node.text,
      start: node.startIndex,
      end: node.endIndex,
      from: node.startPosition,
      to: node.endPosition,
    })),
  );
}

it.each([
  '(function* () { yield 1; })',
  '(function () {})!',
  '((x: number) => x) satisfies Fn',
  'memo(/* component */ () => null) as FC',
])('keeps the full query for a nested declaration initialized with %s', (initializer) => {
  const root = getTsParser().parse(
    `function f() { const first = 1, last = ${initializer}; }`,
  ).rootNode;
  expect(root.hasError).toBe(false);
  expect(typescriptProvider.compactTreeSitterQuery?.appliesTo(root)).toBe(false);
});

it('ignores a cached compact decision after an in-place tree edit', () => {
  const before = 'const f = 1;';
  const after = 'const f = (() => 1);';
  const parser = getTsParser();
  const tree = parser.parse(before);
  const root = tree.rootNode;
  const compact = typescriptProvider.compactTreeSitterQuery;
  expect(compact?.appliesTo(root)).toBe(true);

  tree.edit({
    startIndex: 0,
    oldEndIndex: before.length,
    newEndIndex: after.length,
    startPosition: { row: 0, column: 0 },
    oldEndPosition: { row: 0, column: before.length },
    newEndPosition: { row: 0, column: after.length },
  });
  expect(root.hasChanges).toBe(true);
  expect(compact?.appliesTo(root)).toBe(false);
  expect(compact?.appliesTo(parser.parse(after, tree).rootNode)).toBe(false);
});

it.each(['sample.ts', 'sample.tsx'])('scans nested initializers only once in %s', (file) => {
  const depth = 8;
  const nested =
    'const x = { m() {'.repeat(depth) + 'return [1, 2, 3];' + '} } as const;'.repeat(depth);
  const root = getTsParser(file).parse(nested + 'const later = (() => 1);').rootNode;
  expect(root.hasError).toBe(false);

  let prototype = Object.getPrototypeOf(root);
  while (!Object.hasOwn(prototype, 'descendantsOfType'))
    prototype = Object.getPrototypeOf(prototype);
  const scans = vi.spyOn(prototype, 'descendantsOfType');
  try {
    expect(typescriptProvider.compactTreeSitterQuery?.appliesTo(root)).toBe(false);
    // One pass over the root, then just the outer initializer and the later sibling.
    expect(scans.mock.calls.length).toBeLessThanOrEqual(3);
  } finally {
    scans.mockRestore();
  }
});

it.each(['sample.ts', 'sample.tsx'])(
  'preserves ordered captures when %s first needs wrapped declarations',
  (file) => {
    const parser = getTsParser(file);
    const compact = typescriptProvider.compactTreeSitterQuery;
    if (!compact) throw new Error('Expected a compact definition query');
    const view = file.endsWith('.tsx') ? '<Card />' : 'Card()';
    const ordinary = parser.parse(`
      import { Card } from './card';
      const text = '🦊', value = text as string, next = value!;
      export const Render = () => ${view};
      const Plain = memo(() => Render());
      const handlers = {
        save: memo(wrap(function () {}, x => x)),
        'open': api.mutation(wrap(x => x, function () {})),
        "create": handler(() => 1),
        update: api.wrap(function () {}),
        ignored: items.map(x => x),
      };
      function f() { return (value); }
    `).rootNode;
    const wrapped = parser.parse(`
      const first = 1, Later = ((x: number) => x + first) satisfies Fn;
      export const View = (React.memo(/* first */ () => ${view}) as FC);
      var iter = (function* () { yield 1; });
      const handle = (setTimeout(() => tick(), 1) as Timer);
      const mapped = items.map(x => x) as List;
      const cmp = memo(Card, (a, b) => a === b) as FC;
    `).rootNode;
    const broken = parser.parse('const incomplete = ;').rootNode;
    expect(ordinary.hasError).toBe(false);
    expect(wrapped.hasError).toBe(false);
    expect(broken.hasError).toBe(true);
    expect(compact.appliesTo(ordinary)).toBe(true);
    expect(compact.appliesTo(wrapped)).toBe(false);
    expect(compact.appliesTo(broken)).toBe(false);

    const early = getTsScopeQueryForTree(file, ordinary);
    expect(getTsScopeQueryForTree(file, ordinary)).toBe(early);
    const late = getTsScopeQueryForTree(file, wrapped);
    const full = getTsScopeQuery(file);
    expect(early).not.toBe(full);
    expect(late).toBe(full);
    expect(getTsScopeQueryForTree(file, ordinary)).toBe(full);
    expect(captures(early, ordinary)).toEqual(captures(full, ordinary));

    const definitions = new Parser.Query(parser.getLanguage(), TYPESCRIPT_QUERIES);
    const subset = new Parser.Query(parser.getLanguage(), compact.source);
    expect(captures(subset, ordinary)).toEqual(captures(definitions, ordinary));
    // A single call can contain both callback forms. Each has its own match.
    const handlerNames = captures(definitions, ordinary)
      .filter((group) => group.some((c) => c.name === 'definition.function' && c.type === 'pair'))
      .map((group) => group.find((c) => c.name === 'name')?.text);
    expect(handlerNames).toEqual(['save', 'save', 'open', 'open', 'create', 'update']);
    for (const [query, tag, name] of [
      [definitions, 'definition.function', 'name'],
      [full, 'declaration.function', 'declaration.name'],
    ] as const) {
      const names = captures(query, wrapped)
        .filter((group) => group.some((c) => c.name === tag))
        .map((group) => group.find((c) => c.name === name)?.text);
      expect(names).toEqual(expect.arrayContaining(['Later', 'View', 'iter']));
      for (const excluded of ['handle', 'mapped', 'cmp']) expect(names).not.toContain(excluded);
    }
  },
  20_000,
);
