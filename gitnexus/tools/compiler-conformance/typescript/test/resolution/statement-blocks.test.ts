import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '@babel/parser';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { getProviderForFile } from '../../../../../dist/core/ingestion/languages/index.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['main.js', 'main.ts', 'main.tsx']) {
  test('separates labelled blocks from the following expression in ' + file, async () => {
    const provider = getProviderForFile(file);
    assert.ok(provider);
    const parser = await createParserForLanguage(provider.id, file);
    const block = '{ /* 🦊 */ first: { second: run() /* tail */ } }';
    for (const after of ['[key()]', '(run())', '/1/g', '`ok`', '+run()', '-run()']) {
      const source = block + ' /* separator */ ' + after + ';';
      const { body } = parse(source).program;
      assert.deepEqual(
        body.map((statement) => statement.type),
        ['BlockStatement', 'ExpressionStatement'],
      );
      const raw = parser.parse(source);
      const fixed = provider.recoverParseTree?.(raw, source) ?? raw;
      const root = fixed.rootNode;
      assert.equal(root.hasError, false, source);
      const nodes = root.namedChildren.filter((child) => !child.isExtra);
      assert.deepEqual(
        nodes.map((child) => child.type),
        ['statement_block', 'expression_statement'],
        source,
      );
      assert.deepEqual(
        nodes.map((child) => [child.startIndex, child.endIndex]),
        body.map((statement) => [statement.start, statement.end]),
      );
      const labels = root.descendantsOfType('labeled_statement');
      assert.deepEqual(
        labels.map((node) => node.childForFieldName('label')?.text),
        ['first', 'second'],
      );
      assert.deepEqual(
        labels.map((node) => node.text),
        ['first: { second: run() /* tail */ }', 'second: run()'],
      );
      assert.deepEqual(root.descendantsOfType('empty_statement'), []);
      assert.deepEqual(
        root.descendantsOfType('call_expression').map((node) => node.text),
        after.includes('()') ? ['run()', after.includes('key') ? 'key()' : 'run()'] : ['run()'],
      );
      assert.equal(provider.recoverParseTree?.(fixed, source), fixed);
    }
  });

  test('preserves the module boundary, expression and identifier spans in ' + file, async () => {
    const provider = getProviderForFile(file);
    assert.ok(provider);
    const parser = await createParserForLanguage(provider.id, file);
    const tails = ['[key()];', '(next());'];
    if (file.endsWith('.ts')) tails.push('<number>next();');
    if (file.endsWith('.tsx')) tails.push('<Tag item={next()} />;');
    if (file !== 'main.js') tails.push('(next as Fn)();', '(next satisfies Fn)();', '(next!)();');
    for (const tail of tails) {
      const source = 'export {};\u3000{π: run()  }\u00a0' + tail;
      const raw = parser.parse(source);
      const fixed = provider.recoverParseTree?.(raw, source) ?? raw;
      const root = fixed.rootNode;
      assert.equal(root.hasError, false, source);
      assert.deepEqual(
        root.descendantsOfType('labeled_statement').map((node) => node.text),
        ['π: run()'],
      );
      assert.deepEqual(
        root.descendantsOfType('expression_statement').map((node) => node.text),
        ['run()', tail],
      );
    }
  });

  test(
    'keeps real object expressions and rejects unproven label boundaries in ' + file,
    async () => {
      const provider = getProviderForFile(file);
      assert.ok(provider);
      const parser = await createParserForLanguage(provider.id, file);
      const controls = [
        '({length: 1})[key()];',
        'const value = { length: 1 }[key()];',
        'function read(){ return { length: 1 }[key()] }',
        'if (ok) use({length: 1});',
        '{ "length": 3 }[index];',
        '{ x: 1, y: 2 };',
        '{ default: run() }[key()];',
        '{ \\u0069f: run() }[key()];',
        '{ first: { first: run() } }[key()];',
        '{ first: run() }.next();',
      ];
      if (file !== 'main.js')
        controls.push(
          'const x = { label: run() } as const;',
          'const x = { label: run() } satisfies Config;',
        );
      if (file.endsWith('.tsx')) controls.push('const el = <Tag item={{label: run()}[key()]} />;');
      for (const source of controls) {
        const raw = parser.parse(source);
        assert.equal(provider.recoverParseTree?.(raw, source), raw, source);
      }
    },
  );

  test('keeps statement calls and real object access distinct on replay in ' + file, async () => {
    const library = 'export function one() { return 1 } export function two() { return 2 }';
    await assertCachedCalls(
      {
        'library.js': library,
        'decoy.js': library,
        [file]: `import { one, two } from "./library.js"
export function pick() {
  {length: one()}[two()]
  {before: one()}(two())
  return ({ value: two }).value()
}`,
      },
      [
        'Function:' + file + ':pick -> Function:library.js:one',
        'Function:' + file + ':pick -> Function:library.js:two',
        'Function:' + file + ':pick -> Function:library.js:two',
      ],
      ({ graph }) => {
        // A free-call aggregate and a located property dispatch share the target.
        const caller = 'Function:' + file + ':pick->Function:library.js:';
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id).sort(),
          ['one', 'two', 'two:5:9:5:33'].map((suffix) => 'rel:CALLS:' + caller + suffix),
        );
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id),
          ['rel:USES:' + caller + 'two:5:19:5:22'],
        );
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
            edge.sourceId,
            edge.targetId,
          ]),
          [['File:' + file, 'File:library.js']],
        );
      },
    );
  });
}
