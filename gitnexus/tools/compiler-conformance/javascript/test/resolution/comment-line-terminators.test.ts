import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '@babel/parser';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../../dist/core/ingestion/languages/typescript.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const [ext, provider] of [
  ['js', javascriptProvider],
  ['ts', typescriptProvider],
] as const) {
  const file = 'read.' + ext;
  test('the hashbang and a block comment each end a line in ' + ext, async () => {
    const source =
      '#!/usr/bin/env node\u2028function first() {}\nfunction second() {}\n' +
      'export function read() { first()/*\r\n*/second(); }';
    const program = parse(source, { sourceType: 'module' }).program;
    assert.equal(program.body.length, 3);
    const read = 'Function:' + file + ':read -> Function:' + file + ':';
    await assertCachedCalls(
      {
        [file]: source,
        ['decoy.' + ext]: 'export function first() {}\nexport function second() {}',
      },
      [read + 'first', read + 'second'],
      ({ graph }) => {
        const first = graph.getNode('Function:' + file + ':first');
        assert.ok(first);
        assert.equal(first.properties.startColumn, program.body[0]?.start);
        assert.equal(first.properties.startLine, 0);
      },
    );
  });

  test(
    'a comment after non-ASCII or control whitespace ends a restricted production in ' + ext,
    async () => {
      const parser = await createParserForLanguage(provider.id, file);
      for (const space of ['\u00a0', '\u2003', '\v', '\f', '\u00a0/* inline */\u00a0']) {
        for (const keyword of ['return', 'yield']) {
          const text = 'function* read(){' + keyword + space + '/*\n*/new Item()}';
          const fn = parse(text).program.body[0];
          assert.ok(fn?.type === 'FunctionDeclaration');
          assert.equal(fn.body.body.length, 2);
          const raw = parser.parse(text);
          const root = (provider.recoverParseTree?.(raw, text) ?? raw).rootNode;
          assert.equal(root.hasError, false);
          const kind = keyword === 'return' ? 'return_statement' : 'yield_expression';
          assert.equal(root.descendantsOfType(kind)[0]?.text, keyword);
          assert.equal(
            root.descendantsOfType('new_expression')[0]?.startIndex,
            text.indexOf('new'),
          );
        }
      }
      const text = 'function read(){return value /* inline */ /*\n*/new Item()}';
      const raw = parser.parse(text);
      const root = (provider.recoverParseTree?.(raw, text) ?? raw).rootNode;
      const [statement] = root.descendantsOfType('return_statement');
      assert.equal(statement?.firstNamedChild?.text, 'value');
      assert.equal(root.descendantsOfType('new_expression')[0]?.startIndex, text.indexOf('new'));
      assert.deepEqual(
        root.descendantsOfType('comment').map((node) => node.text),
        ['/* inline */', '/*\n*/'],
      );
    },
  );

  test('a constructor after a bare return cannot supply the next receiver in ' + ext, async () => {
    const fn = 'Function:' + file + ':';
    const item = 'Class:' + file + ':Item';
    await assertCachedCalls(
      {
        [file]:
          'class Item { run() {} }\n' +
          'function make() { return\u00a0/* inline */new Item() }\n' +
          'function empty() { return\u00a0/*\n*/new Item() }\n' +
          'export function read() { return make().run() }\n' +
          'export function missing() { return empty()?.run() }',
      },
      [
        fn + 'make -> ' + item,
        fn + 'empty -> ' + item,
        fn + 'read -> ' + fn + 'make',
        fn + 'read -> Method:' + file + ':Item.run#0',
        fn + 'missing -> ' + fn + 'empty',
      ],
    );
  });

  test('exposes restricted productions after a short first line in ' + ext, async () => {
    const parser = await createParserForLanguage(provider.id, file);
    const headers = ['#!hidden\r', '#!hidden\u2028', '#!hidden\u2029'];
    if (ext === 'js') headers.push('<!--hidden\r', '-->hidden\r');
    for (const header of headers) {
      const text = header + 'function read(){return\u00a0/*\n*/new Item()}';
      const fn = parse(text).program.body[0];
      assert.ok(fn?.type === 'FunctionDeclaration');
      assert.equal(fn.body.body.length, 2);
      const raw = parser.parse(text);
      const tree = provider.recoverParseTree?.(raw, text) ?? raw;
      assert.equal(tree.rootNode.hasError, false);
      const returned = tree.rootNode.descendantsOfType('return_statement')[0];
      assert.equal(returned?.text, 'return');
      assert.equal(returned?.startIndex, fn.body.body[0]?.start);
      assert.equal(
        tree.rootNode.descendantsOfType('new_expression')[0]?.startIndex,
        fn.body.body[1]?.start,
      );
      assert.equal(provider.recoverParseTree?.(tree, text), tree);
      const invalid = text.replace('new Item()', 'const =');
      assert.throws(() => parse(invalid), SyntaxError);
      const broken = parser.parse(invalid);
      assert.equal(provider.recoverParseTree?.(broken, invalid), broken);
    }
  });

  test('line terminators in comments preserve the original declarations in ' + ext, async () => {
    const parser = await createParserForLanguage(provider.id, file);
    const recover = (input: string) => {
      const tree = parser.parse(input);
      return (provider.recoverParseTree?.(tree, input) ?? tree).rootNode;
    };
    for (const line of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
      const text = '#!🐈' + line + 'function run(){}';
      const reference = parse(text).program.body[0];
      const root = recover(text);
      const declaration = root.descendantsOfType('function_declaration')[0];
      assert.ok(declaration, JSON.stringify(line));
      assert.equal(declaration.startIndex, reference?.start);
      assert.equal(declaration.text, 'function run(){}');
      assert.equal(root.text, text);
      const comment = '/*a' + line + 'b*/';
      const statements = 'first()' + comment + 'second()';
      const body = recover(statements);
      assert.equal(body.hasError, false);
      assert.deepEqual(
        body.descendantsOfType('call_expression').map((n) => n.text),
        ['first()', 'second()'],
      );
      assert.equal(body.descendantsOfType('comment')[0]?.text, comment);
      const returned = recover('function read(){ return ' + comment + 'first(); }');
      assert.equal(returned.descendantsOfType('return_statement')[0]?.text, 'return');
    }
    const joined = 'first()/*\n*/(arg)';
    assert.equal(recover(joined).firstNamedChild?.firstNamedChild?.text, joined);
    const inline = 'function read(){ return /* inline */ first(); }';
    assert.equal(
      recover(inline).descendantsOfType('return_statement')[0]?.text,
      'return /* inline */ first();',
    );
    const invalid = 'first()/* inline */second()';
    assert.throws(() => parse(invalid), SyntaxError);
    assert.equal(recover(invalid).hasError, true);
    const literal = 'const data = "#! /bin/js /*\\n*/";';
    assert.equal(
      recover(literal).descendantsOfType('string')[0]?.text,
      literal.slice(literal.indexOf('"'), -1),
    );
  });
}
