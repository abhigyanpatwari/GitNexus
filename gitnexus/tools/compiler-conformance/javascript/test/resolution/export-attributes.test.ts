import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '@babel/parser';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../../dist/core/ingestion/languages/typescript.js';
import { referenceEdgeKey } from '../../../../../dist/core/ingestion/scope-resolution/graph-bridge/edges.js';
import { splitImportStatement } from '../../../../../dist/core/ingestion/languages/typescript/import-decomposer.js';
import { interpretTsImport } from '../../../../../dist/core/ingestion/languages/typescript/interpret.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

// ECMA-262 §§16.2.2–3. WithClause is shared by imports and re-exports.
// None of its keys, values or comments can introduce local bindings.
const barrel = `export { run as chosen } from './named.js' with { if: 'ok' };
export * as ns from './ns.js' with { "lang": 'en', };
export * from './star.js' with { format: 'esm' }
export {} from './empty.js' with {};`;

for (const [ext, provider] of [
  ['js', javascriptProvider],
  ['ts', typescriptProvider],
] as const) {
  test('keeps re-export ownership and original WithClause ranges in ' + ext, async () => {
    const parser = await createParserForLanguage(provider.id, 'barrel.' + ext);
    for (const text of [
      barrel,
      "import x from './x.js'\nwith {};\nexport * from './lib.js'\r\nwith {};",
      "export * from './lib.js' /* 🍐 */ with /* x */ { '\\u0078': '}', if: 'x', };",
      "export * from './lib.js' with /*\n*/ { /*\n*/'\\uD800': 'ok', };",
      "export * from './lib.js' with { with: 'ok', using: 'reserved' };",
      "export * from './lib.js' with { using: 'reserved' };",
      "export * from './lib.js' with { k: 'v' }/*\n*/; export * from './extra.js';",
      "export * from './lib.js' with { k: 'v' }/* a */ /*\n*/; export * from './extra.js';",
      "export * from './lib.js' with { k: 'v' }\rexport * from './extra.js';",
      "export * from './lib.js' with { /* }\r\n */ k: 'v' };",
      "export * from './lib.js' with { /* }\n */ k: 'v' }\rexport * from './extra.js';",
      "export * from './lib.js' with { k: '}' }\u2028export * from './extra.js';",
      "export * from './lib.js' with { \\u{78}\r: 'v' };",
      "export * from './lib.js' with { a\\u{78}\\u{79}\u2028: 'v' }\rexport * from './extra.js';",
      "export * from './lib.js' with { k: 'v' }\u2028export * from './extra.js';",
      "export * from './lib.js' // before\nwith { lang: 'en' }",
      "export { run as 'foo bar' } from './lib.js' with\n{ π: 'ok' };",
      "export * from './lib.js' with // note\n{ mode: 'esm' };",
      "export * from './lib.js' with { lang: 'en' }\nexport {} from './extra.js' with {}",
    ]) {
      const expected = parse(text, { sourceType: 'module' }).program.body;
      const raw = parser.parse(text);
      const tree = provider.recoverParseTree?.(raw, text) ?? raw;
      assert.equal(tree.rootNode.hasError, false, text);
      assert.equal(tree.rootNode.text, text);
      assert.deepEqual(
        tree.rootNode.namedChildren.map((node) => {
          const path = node.childForFieldName('source');
          return [
            node.type,
            node.startIndex,
            node.endIndex,
            node.text,
            path?.startIndex,
            path?.endIndex,
            path?.text,
          ];
        }),
        expected.map((node) => {
          assert.ok('source' in node && node.source && node.start != null && node.end != null);
          const path = node.source;
          return [
            node.type === 'ImportDeclaration' ? 'import_statement' : 'export_statement',
            node.start,
            node.end,
            text.slice(node.start, node.end),
            path.start,
            path.end,
            path.extra?.raw,
          ];
        }),
        text,
      );
    }
  });

  test('distinguishes split attributes from a block after a with property in ' + ext, async () => {
    const parser = await createParserForLanguage(provider.id, 'barrel.' + ext);
    const source = `export * from './api.js'
with /* note */
{ mode: 'esm' };
obj.with
{label: first()}[next()];`;
    const expected = parse(source, { sourceType: 'module' }).program.body;
    const raw = parser.parse(source);
    const root = (provider.recoverParseTree?.(raw, source) ?? raw).rootNode;
    assert.equal(root.hasError, false);
    assert.deepEqual(
      root.namedChildren.map((node) => [node.startIndex, node.endIndex]),
      expected.map((node) => [node.start, node.end]),
    );
    assert.deepEqual(
      root.descendantsOfType('labeled_statement').map((node) => node.text),
      ['label: first()'],
    );
  });

  test('preserves the ASI boundary after intervening comments in ' + ext, async () => {
    const parser = await createParserForLanguage(provider.id, 'barrel.' + ext);
    for (const gap of ['/* a */\r', ' /* a */ /* b */\u2028', '/* a *//*\u2029*/']) {
      const source =
        "export { run } from './api.js' with { mode: 'esm' }" + gap + "export * from './extra.js';";
      const expected = parse(source, { sourceType: 'module' }).program.body;
      const raw = parser.parse(source);
      const tree = provider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.hasError, false, source);
      const statements = tree.rootNode.descendantsOfType('export_statement');
      assert.deepEqual(
        statements.map((node) => [node.startIndex, node.endIndex]),
        expected.map((node) => [node.start, node.end]),
      );
      assert.deepEqual(
        statements.map((node) => node.childForFieldName('source')?.text),
        ["'./api.js'", "'./extra.js'"],
      );
    }
  });

  test('checks attribute keys, values, ASI and statement ownership in ' + ext, async () => {
    const parser = await createParserForLanguage(provider.id, 'barrel.' + ext);
    const start = "export * from './lib.js'";
    const good = start + " with {type:'json', 'mode':'ok'};";
    const valid = parser.parse(good);
    assert.equal((provider.recoverParseTree?.(valid, good) ?? valid).rootNode.hasError, false);
    for (const text of [
      start + " with {type:'json', 'typ\\u0065':'js'};",
      start + " with {\\u0078:'json', x:'js'};",
      start + " with {\\u{78}\r:'json', x:'js'};",
      start + " with {\\u{78}\r:'json'} next();",
      start + " with {['k']:'v'};",
      start + " with {42:'v'};",
      start + ' with {k:value};',
      start + ' with /* note */\n{k:value};',
      start + ' with {k:run()};',
      start + ' with {k};',
      start + ' with {...options};',
      start + " with {k:'a'} with {k:'b'};",
      start + " with {k:'a'} /* next */ with {k:'b'};",
      start + " with {k:'a'} next();",
      start + " with { /* }\r\n */ k:'a' } next();",
      start + " with {k:'a'} /* first */ /* second */ next();",
      start + '\nwith {} next();',
      start + ';\nwith {};',
      "export {} with {k:'v'};",
      "export default 'x' with {k:'v'};",
      "export * from '\\8' with {k:'v'};",
      "const item = 'x' with {k:'v'};",
      good + " import 'x' with {k:'v',k:'v'};",
      good + ' function incomplete( {',
    ]) {
      assert.throws(() => parse(text, { sourceType: 'module' }), SyntaxError, text);
      const raw = parser.parse(text);
      assert.ok((provider.recoverParseTree?.(raw, text) ?? raw) === raw, text);
    }
  });

  test('retains exact attributed barrel imports and call sites on replay in ' + ext, async () => {
    const caller = 'Function:app.' + ext + ':use';
    const calls = [
      ['named', 'run', 24, 32],
      ['ns', 'run', 34, 42],
      ['star', 'own', 44, 49],
    ] as const;
    const targets = calls.map(([file, fn]) => 'Function:' + file + '.' + ext + ':' + fn);
    await assertCachedCalls(
      {
        ['app.' + ext]:
          "import { chosen, ns, own } from './barrel.js';\nexport function use() { chosen(); ns.run(); own(); }",
        ['barrel.' + ext]: barrel,
        ['named.' + ext]: 'export function run() {}',
        ['ns.' + ext]: 'export function run() {}',
        ['star.' + ext]: 'export function own() {}',
        ['empty.' + ext]: 'export function ignored() {}',
        ['decoy.' + ext]:
          'export function run() {} export function own() {} export function chosen() {}',
      },
      targets.map((target) => caller + ' -> ' + target),
      ({ graph }) => {
        const paths = (from: string, to: string) => [
          'File:' + from + '.' + ext,
          'File:' + to + '.' + ext,
        ];
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
            edge.sourceId,
            edge.targetId,
          ]).sort(),
          [
            paths('app', 'barrel'),
            ...['empty', 'named', 'ns', 'star'].map((name) => paths('barrel', name)),
          ],
        );
        for (const target of targets) assert.equal(graph.getNode(target)?.properties.startLine, 0);
        // The graph keys direct calls by caller + target and dispatches
        // namespace members per source range.
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id).sort(),
          calls
            .map(
              ([file, , startCol, endCol], i) =>
                'rel:' +
                referenceEdgeKey(
                  'CALLS',
                  caller,
                  targets[i],
                  {
                    kind: 'call',
                    atRange: { startLine: 2, endLine: 2, startCol, endCol },
                  },
                  file !== 'ns',
                ),
            )
            .sort(),
        );
      },
    );
  });
}

test('retains the loader spelling and location only for attributed type re-exports', async () => {
  const parser = await createParserForLanguage(typescriptProvider.id, 'barrel.ts');
  const start = "export type { Item } from 'pkg' with ";
  const syntax = String.raw`{ 'resolution-\u006dode': 're\u0071uire', };`;
  const text = start + syntax;
  const raw = parser.parse(text);
  const tree = typescriptProvider.recoverParseTree?.(raw, text) ?? raw;
  const statement = tree.rootNode.firstNamedChild;
  assert.ok(statement);
  const [entry] = splitImportStatement(statement);
  assert.ok(entry);
  const loader = entry['@import.loader'];
  assert.equal(loader?.text, 'require');
  assert.equal(interpretTsImport(entry)?.loader, 'require');
  assert.deepEqual(loader?.range, {
    startLine: 1,
    startCol: text.indexOf("'re\\u"),
    endLine: 1,
    endCol: text.lastIndexOf("'") + 1,
  });
  for (const suffix of [
    "{ 'resolution-mode': 'unknown' };",
    "{ 'resolution-mode': 'import', extra: 'x' };",
    "{ mode: 'import' };",
    '{};',
  ]) {
    const invalid = start + suffix;
    const input = parser.parse(invalid);
    assert.ok((typescriptProvider.recoverParseTree?.(input, invalid) ?? input) === input, suffix);
  }
});

test('retains the source spelling of a keyword import with an escaped local alias', async () => {
  const parser = await createParserForLanguage(javascriptProvider.id, 'app.js');
  const statement = String.raw`import { if as \u0061 } from './owner.js';`;
  parse(statement, { sourceType: 'module' });
  const raw = parser.parse(statement);
  const tree = javascriptProvider.recoverParseTree?.(raw, statement) ?? raw;
  assert.equal(tree.rootNode.hasError, false);
  const alias = tree.rootNode.descendantsOfType('import_specifier')[0]?.childForFieldName('alias');
  assert.equal(alias?.text, String.raw`\u0061`);
  assert.equal(alias?.startIndex, statement.indexOf(String.raw`\u0061`));
  const duplicate = statement + ' const a = 1;';
  assert.throws(() => parse(duplicate, { sourceType: 'module' }), SyntaxError);
  const invalid = parser.parse(duplicate);
  assert.equal(javascriptProvider.recoverParseTree?.(invalid, duplicate), invalid);
  await assertCachedCalls(
    {
      'app.js': statement + ' export function invoke() { a(); }',
      'owner.js': 'function real() {} export { real as if };',
      'decoy.js': 'export function a() {}',
    },
    ['Function:app.js:invoke -> Function:owner.js:real'],
  );
});
