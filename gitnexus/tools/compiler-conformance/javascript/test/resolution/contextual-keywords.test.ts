import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parse } from '@babel/parser';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../../dist/core/ingestion/languages/typescript.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const [file, provider] of [
  ['script.js', javascriptProvider],
  ['script.ts', typescriptProvider],
] as const) {
  const fn = (name: string) => 'Function:' + file + ':' + name;

  it('keeps async loop destructuring local to its loop in ' + file, async () => {
    const source = `function action() {}
async function shadow(rows) { for await (let [action] of rows) action(); }
async function pair(rows) { for /* loop */ await (let /* 🧪 */ [key, action] of rows) action(); }
async function nested(rows) { for await (let [{ run: action }] of rows) action(); }
async function fallback(rows) { for await (let [action = defaults.run] of rows) action(); }
async function other(rows) { for await (let [value] of rows) action(); }
async function indexed(rows, obj) { for await (obj[key] of rows) action(); }
async function after(rows) { for await (let [action] of rows) {} action(); }`;
    parse(source, { sourceType: 'script' });
    const parser = await createParserForLanguage(provider.id, file);
    const tree = parser.parse(source);
    const root = provider.recoverParseTree?.(tree, source)?.rootNode;
    assert.ok(root && !root.hasError);
    const loop = root.descendantsOfType('for_in_statement')[1];
    assert.equal(loop.childForFieldName('kind')?.type, 'let');
    assert.ok(loop.children.some((child) => child.type === 'await'));
    const left = loop.childForFieldName('left');
    assert.equal(left?.type, 'array_pattern');
    assert.equal(left?.text, '[key, action]');
    assert.equal(left?.startIndex, source.indexOf('[key, action]'));
    await assertCachedCalls(
      { [file]: source },
      ['other', 'indexed', 'after'].map((name) => fn(name) + ' -> ' + fn('action')),
    );
  });

  it('leaves unambiguous loop heads and invalid targets untouched in ' + file, async () => {
    const parser = await createParserForLanguage(provider.id, file);
    for (const head of [
      'for (let [x] of rows)',
      'for await (let [x, ...tail] of rows)',
      'for await (let [x,] of rows)',
      'for await (const [x] of rows)',
      'for await (let { x } of rows)',
      'for await (obj[x] of rows)',
      'for await ((let[x]) of rows)',
    ]) {
      const source = 'async function read(rows) { ' + head + ' {} }';
      parse(source, { sourceType: 'script' });
      const tree = parser.parse(source);
      assert.equal(provider.recoverParseTree?.(tree, source), tree, head);
    }
    for (const target of ['obj.key', 'obj[key]', 'read()', 'x, obj.key = fallback']) {
      const source = 'async function read(rows) { for await (let [' + target + '] of rows) {} }';
      assert.throws(() => parse(source, { sourceType: 'script' }), SyntaxError);
      const tree = parser.parse(source);
      assert.equal(provider.recoverParseTree?.(tree, source), tree, target);
    }
  });

  it('distinguishes lexical calls from generator and async operators in ' + file, async () => {
    const source = `function yield(value) { return value; }
function await(value) { return value; }
function read() { yield(1); await(2); }
function* sequence() {
  yield(3);
  function nested() { yield(4); }
}
async function pause() { await(5); }
function shadow(yield) { yield(6); }`;
    parse(source, { sourceType: 'script' });
    await assertCachedCalls({ [file]: source }, [
      fn('read') + ' -> ' + fn('yield'),
      fn('read') + ' -> ' + fn('await'),
      fn('sequence.nested@5:2') + ' -> ' + fn('yield'),
    ]);
  });

  it(
    'uses outer generator context for computed keys and script declarations for calls in ' + file,
    async () => {
      const parser = await createParserForLanguage(provider.id, file);
      const generator = 'function* produce() { const item = { get [yield]() {}, [yield]() {} }; }';
      parse(generator, { sourceType: 'script' });
      const tree = parser.parse(generator);
      assert.equal(provider.recoverParseTree?.(tree, generator), tree);
      const top = `function await(value) { return value; }
function yield(value) { return value; }
await(7);
yield(8);`;
      parse(top, { sourceType: 'script' });
      await assertCachedCalls({ [file]: top }, [
        'File:' + file + ' -> ' + fn('await'),
        'File:' + file + ' -> ' + fn('yield'),
      ]);
      for (const source of ['yield * x = 1;', '(yield * x) = 1;', 'yield;']) {
        const sourceType = source === 'yield;' ? 'module' : 'script';
        assert.throws(() => parse(source, { sourceType }), SyntaxError);
        const invalid = parser.parse(source);
        assert.equal(provider.recoverParseTree?.(invalid, source), invalid);
      }
      const module = 'await(value);';
      parse(module, { sourceType: 'module' });
      const unbound = parser.parse(module);
      assert.equal(provider.recoverParseTree?.(unbound, module), unbound);
    },
  );

  it(
    'resolves script await calls in class methods and top-level lexical bindings in ' + file,
    async () => {
      const source = `const await = (value) => value;
await /* call */ (1);
class Handler {
  run() { return await /* call */ (2); }
  async pause() { return await(3); }
}`;
      parse(source, { sourceType: 'script' });
      await assertCachedCalls({ [file]: source }, [
        'File:' + file + ' -> ' + fn('await'),
        'Method:' + file + ':Handler.run#0 -> ' + fn('await'),
      ]);
    },
  );

  it('distinguishes class initializers, computed keys and static blocks in ' + file, async () => {
    const parser = await createParserForLanguage(provider.id, file);
    for (const declaration of [
      'function await(x) { return x; }',
      'var first, await = x => x;',
      'let { task: await } = api;',
      'var [await] = tasks;',
    ]) {
      const source =
        declaration +
        `
await /* comment */ (0);
async function outer() {
  class Handler {
    [await(1)]() { await(2); }
    value = await(3);
    static { const read = () => await(4); }
    async pause() { await(5); }
  }
}`;
      parse(source, { sourceType: 'script' });
      const tree = parser.parse(source);
      const root = provider.recoverParseTree?.(tree, source)?.rootNode;
      assert.ok(root && !root.hasError);
      assert.deepEqual(
        root.descendantsOfType('call_expression').map((call) => call.text),
        ['await /* comment */ (0)', 'await(2)', 'await(3)', 'await(4)'],
      );
      assert.deepEqual(
        root.descendantsOfType('await_expression').map((op) => op.text),
        ['await(1)', 'await(5)'],
      );
    }
    for (const source of [
      'const await = fn; class C { static { await(1); } }',
      'export {}; function f(){ await(1); }',
    ]) {
      assert.throws(
        () => parse(source, { sourceType: source.startsWith('export') ? 'module' : 'script' }),
        SyntaxError,
      );
      const invalid = parser.parse(source);
      assert.equal(provider.recoverParseTree?.(invalid, source), invalid);
    }
  });

  it(
    'keeps the awaited call chain separate from a script function named await in ' + file,
    async () => {
      const source = `function await(x) { return x; }
class Reader { next() { return 1; } }
async function read() { return await (new Reader()).next(); }
function ordinary() { return await(1); }`;
      parse(source, { sourceType: 'script' });
      await assertCachedCalls({ [file]: source }, [
        fn('read') + ' -> Class:' + file + ':Reader',
        fn('read') + ' -> Method:' + file + ':Reader.next#0',
        fn('ordinary') + ' -> ' + fn('await'),
      ]);
    },
  );

  it(
    'preserves the full operand of await before calls and optional access in ' + file,
    async () => {
      const parser = await createParserForLanguage(provider.id, file);
      for (const operand of [
        '(await ref()).next()',
        '[11]?.[0]',
        '(value)?.next().then(done)',
        '(fn)(await (factory()).read())',
        '(value).method().field',
      ]) {
        for (const source of [
          'async function work() { return await /* gap */ ' + operand + '; }',
          'export const answer = await /* gap */ ' + operand + ';',
        ]) {
          parse(source, { sourceType: 'module' });
          const raw = parser.parse(source);
          const fixed = provider.recoverParseTree?.(raw, source) ?? raw;
          assert.equal(fixed.rootNode.hasError, false, source);
          const [expression] = fixed.rootNode.descendantsOfType('await_expression');
          const start = source.indexOf('await');
          assert.equal(expression?.startIndex, start, source);
          assert.equal(expression?.endIndex, source.indexOf(operand) + operand.length, source);
          assert.equal(expression?.text, 'await /* gap */ ' + operand);
          assert.ok((provider.recoverParseTree?.(fixed, source) ?? fixed) === fixed);
        }
      }
      for (const source of [
        'function await(value) { return value; } await(0).next();',
        'async function outer() { function inner() { await(0).next(); } }',
        'const x = { await() {} }; x.await(0).next();',
        'async function outer() { class C { value = await(1).next(); } }',
      ]) {
        parse(source, { sourceType: 'script' });
        const raw = parser.parse(source);
        const fixed = provider.recoverParseTree?.(raw, source) ?? raw;
        assert.equal(fixed.rootNode.descendantsOfType('await_expression').length, 0, source);
      }
    },
  );

  it('keeps contextual parameters and labels in ' + file, async () => {
    const parser = await createParserForLanguage(provider.id, file);
    const inputs = [
      'var fn = yield => yield;',
      'var fn = (yield) => yield;',
      'var object = { method(yield) { return yield; } };',
      'function* yield() { yield 1; } yield();',
      'function* iter() { function local() { yield = 1; } }',
      'yield: for (;;) { break yield; }',
      'for (async /* gap */ of => of();;) {break;}',
    ];
    for (const source of inputs) {
      parse(source, { sourceType: 'script' });
      const tree = parser.parse(source);
      const fixed = provider.recoverParseTree?.(tree, source);
      assert.ok(fixed && !fixed.rootNode.hasError, source);
      assert.equal(fixed.rootNode.text, source);
      assert.equal(provider.recoverParseTree?.(fixed, source), fixed);
      if (source.startsWith('for')) {
        const [arrow] = fixed.rootNode.descendantsOfType('arrow_function');
        assert.equal(arrow.firstChild?.type, 'async');
        assert.equal(arrow.childForFieldName('parameter')?.text, 'of');
      }
    }
    const head = `function of() {}
function loop() { for (async of => of();;) {break;} }
function direct() { of(); }`;
    await assertCachedCalls({ [file]: head }, [fn('direct') + ' -> ' + fn('of')]);
  });

  it('leaves strict, generator, module and malformed inputs untouched in ' + file, async () => {
    const parser = await createParserForLanguage(provider.id, file);
    for (const source of [
      '"other"; /* gap */ "use strict"; yield = 1;',
      "function f() { 'use strict'; function inner() { yield(1); } }",
      'export {}; yield(1);',
      'class C { method() { yield(1); } }',
      'function* g() { yield = 1; }',
      'function* g() { yield => yield(); }',
      'function* g() { const fn = (yield) => 1; }',
      'for (async /*\n*/ of => of();;) { break; }',
      'for (async of values) { break; }',
      '`\\u{}`;',
      'tag`\\x${broken(}`;',
    ]) {
      assert.throws(() => parse(source, { sourceType: 'unambiguous' }), SyntaxError, source);
      const tree = parser.parse(source);
      assert.equal(provider.recoverParseTree?.(tree, source), tree, source);
    }
  });

  it('preserves the tag, raw escape and substitution ranges in ' + file, async () => {
    const source = `function tag() {}
function helper() {}
function use() { tag\`\\x\${helper()}\\u{}\`; }`;
    parse(source, { sourceType: 'script' });
    const parser = await createParserForLanguage(provider.id, file);
    const tree = parser.parse(source);
    const fixed = provider.recoverParseTree?.(tree, source);
    assert.ok(fixed && !fixed.rootNode.hasError);
    const [template] = fixed.rootNode.descendantsOfType('template_string');
    assert.equal(template.text, '`\\x${helper()}\\u{}`');
    const [substitution] = template.descendantsOfType('template_substitution');
    assert.equal(substitution.startIndex, source.indexOf('${'));
    assert.equal(substitution.text, '${helper()}');
    await assertCachedCalls({ [file]: source }, [
      fn('use') + ' -> ' + fn('tag'),
      fn('use') + ' -> ' + fn('helper'),
    ]);
  });
}
