import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parse } from '@babel/parser';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../../dist/core/ingestion/languages/typescript.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['names.ts', 'names.tsx']) {
  it('keeps await as a parameter of a non-async script arrow in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    for (const body of ['{}', 'await(1)', '{ return await + 1; }', 'await - 4']) {
      const source = 'var f = (await) => ' + body;
      parse(source, { sourceType: 'script' });
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.hasError, false, source);
      const [parameter] = tree.rootNode.descendantsOfType('required_parameter');
      assert.equal(parameter?.childForFieldName('pattern')?.text, 'await');
      assert.equal(tree.rootNode.descendantsOfType('await_expression').length, 0);
      assert.equal(typescriptProvider.recoverParseTree?.(tree, source), tree);
    }
    // In these forms the parser can also lose the arrow boundary.
    for (const source of [
      'const fn = (x, await, y) => await(x, y)',
      'const fn = await => await(1)',
      'const fn = (await = 1) => await',
      'const fn = ({ await }) => await()',
      'const fn = (await: string) => await.length',
    ]) {
      parse(source, { sourceType: 'script', plugins: ['typescript'] });
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.hasError, false, source);
      assert.equal(tree.rootNode.descendantsOfType('arrow_function').length, 1);
      assert.equal(tree.rootNode.descendantsOfType('await_expression').length, 0);
    }
    for (const source of [
      'const f = async (await) => {}',
      'const await = 0; const f = async (await) => {}',
      'async function run() { const f = (await) => {} }',
      'export const f = (await) => {}',
    ]) {
      const sourceType = source.startsWith('export') ? 'module' : 'script';
      assert.throws(() => parse(source, { sourceType }), SyntaxError);
      const raw = parser.parse(source);
      assert.equal(typescriptProvider.recoverParseTree?.(raw, source), raw, source);
    }
  });

  it('keeps abstract member names separate from modifiers in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    const source = [
      'type Shape = { abstract?: true };',
      'interface Flags { abstract<T>(value: T): T }',
      'class Options { abstract?: Shape }',
      'abstract class Base { abstract run(): void; }',
    ].join('\n');
    const raw = parser.parse(source);
    const fixed = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
    const root = fixed.rootNode;
    assert.equal(root.hasError, false);
    const names = root
      .descendantsOfType('property_identifier')
      .filter((n) => n.text === 'abstract');
    assert.deepEqual(
      names.map((n) => n.parent?.type),
      ['property_signature', 'method_signature', 'public_field_definition'],
    );
    assert.deepEqual(
      names.map((n) => n.startIndex),
      [...source.matchAll(/abstract/gu)].slice(0, 3).map((m) => m.index),
    );
    assert.equal(
      root.descendantsOfType('abstract_class_declaration')[0]?.text,
      'abstract class Base { abstract run(): void; }',
    );
    assert.equal(typescriptProvider.recoverParseTree?.(fixed, source), fixed);
    for (const bad of ['abstract??: true', 'abstract field: true', 'abstract: ;']) {
      const invalid = 'interface Broken { ' + bad + ' }';
      const tree = parser.parse(invalid);
      assert.equal(typescriptProvider.recoverParseTree?.(tree, invalid), tree);
    }
  });

  it('retains the key of a modified auto-accessor in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    const source = [
      'abstract class Base { protected abstract accessor /* 🧪 */ value: string; }',
      'class Actual extends Base { override accessor value = "ok"; }',
      'abstract class Named { abstract accessor: string; }',
      'class Method { accessor() {} }',
      'class Field { accessor = 1; }',
      'class Optional { accessor?: string; }',
      'class Generator { accessor\n *items() {} }',
      'abstract class Split { abstract accessor\n other = 1; }',
    ].join('\n');
    const raw = parser.parse(source);
    const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
    assert.equal(tree.rootNode.hasError, false);
    const members = tree.rootNode.descendantsOfType([
      'public_field_definition',
      'method_definition',
    ]);
    assert.deepEqual(
      members.map((member) => member.childForFieldName('name')?.text),
      [
        'value',
        'value',
        'accessor',
        'accessor',
        'accessor',
        'accessor',
        'accessor',
        'items',
        'accessor',
        'other',
      ],
    );
    for (const member of members) {
      const key = member.childForFieldName('name');
      assert.ok(key);
      assert.equal(source.slice(key.startIndex, key.endIndex), key.text);
    }
    assert.equal(typescriptProvider.recoverParseTree?.(tree, source), tree);
  });

  it('separates abstract fields from following class members in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    const source = [
      'class Call { abstract(): void {} }',
      'class Typed { abstract: boolean = false; }',
      'class Box { abstract\n next() { return this.abstract; } constructor() { this.abstract = 1; } }',
      'class Table { abstract /* 🧪\n */ item = 1; constructor() { this.abstract = 2; } }',
      'abstract class Base { protected abstract /* same line */ next(): void; }',
    ].join('\n');
    const raw = parser.parse(source);
    const fixed = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
    const root = fixed.rootNode;
    assert.equal(root.hasError, false);
    const members = root.descendantsOfType([
      'public_field_definition',
      'method_definition',
      'abstract_method_signature',
    ]);
    assert.deepEqual(
      members.map((node) => [node.type, node.childForFieldName('name')?.text]),
      [
        ['method_definition', 'abstract'],
        ['public_field_definition', 'abstract'],
        ['public_field_definition', 'abstract'],
        ['method_definition', 'next'],
        ['method_definition', 'constructor'],
        ['public_field_definition', 'abstract'],
        ['public_field_definition', 'item'],
        ['method_definition', 'constructor'],
        ['abstract_method_signature', 'next'],
      ],
    );
    for (const index of [2, 5]) {
      const field = members[index];
      assert.ok(field);
      assert.equal(source.slice(field.startIndex, field.endIndex), 'abstract');
    }
    assert.equal(typescriptProvider.recoverParseTree?.(fixed, source), fixed);
  });

  for (const name of ['abstract', 'accessor']) {
    it('keeps a method named ' + name + ' across a line break in ' + file, async () => {
      const parser = await createParserForLanguage(typescriptProvider.id, file);
      for (const tail of ['\n () {}', ' /* 🧪\n */ () {}', '\n<T>(x: T) { return x; }']) {
        const method = name + tail;
        const source = 'class Box { ' + method + ' }';
        const raw = parser.parse(source);
        const fixed = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
        const [node] = fixed.rootNode.descendantsOfType('method_definition');
        assert.equal(fixed.rootNode.hasError, false, source);
        assert.equal(node?.childForFieldName('name')?.text, name);
        assert.equal(node?.text, method);
        assert.equal(typescriptProvider.recoverParseTree?.(fixed, source), fixed);
      }
    });
  }

  it('requires a name on the same line as its declaration keyword in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    for (const [word, tail] of [
      ['abstract', 'class Next {}'],
      ['declare', 'function next() {}'],
      ['type', 'value = 1'],
      ['namespace', 'value\n{}'],
      ['module', 'value\n{}'],
      ['interface', 'value\n{}'],
    ]) {
      const source = word + ' /* 🧪\n */ ' + tail;
      const tree = parser.parse(source);
      const fixed = typescriptProvider.recoverParseTree?.(tree, source) ?? tree;
      assert.equal(fixed.rootNode.hasError, false, source);
      const first = fixed.rootNode.firstNamedChild;
      assert.equal(first?.type, 'expression_statement', source);
      assert.equal(first?.text, word);
      assert.equal(first?.firstNamedChild?.type, 'identifier');
      assert.equal(typescriptProvider.recoverParseTree?.(fixed, source), fixed);
    }
  });
}

for (const [file, provider] of [
  ['script.js', javascriptProvider],
  ['script.ts', typescriptProvider],
] as const) {
  const fn = (name: string) => 'Function:' + file + ':' + name;

  it('splits async from a following function across a line terminator in ' + file, async () => {
    const parser = await createParserForLanguage(provider.id, file);
    for (const gap of ['\r', '\u2028', '\u2029', '/* 🧪\n*/', ' /*first*/ /*\r*/ ']) {
      const source = 'var async = 1; async' + gap + 'function* next() {}';
      parse(source, { sourceType: 'script' });
      const raw = parser.parse(source);
      const fixed = provider.recoverParseTree?.(raw, source) ?? raw;
      const [fn] = fixed.rootNode.descendantsOfType('generator_function_declaration');
      assert.equal(fn?.startIndex, source.indexOf('function*'), source);
      assert.equal(fn?.text, 'function* next() {}');
      assert.equal(fixed.rootNode.descendantsOfType('expression_statement')[0]?.text, 'async');
      assert.equal(provider.recoverParseTree?.(fixed, source), fixed);
    }
    for (const source of [
      'async /* same line */ function next() {}',
      'const text = "async/*\\n*/function next() {}";',
      'async /*\n*/ function () {}',
      'export async /*\n*/ function next() {}',
    ]) {
      const raw = parser.parse(source);
      assert.equal(provider.recoverParseTree?.(raw, source), raw, source);
    }
    const source =
      'function helper() {}\nconst async = 1;\n' +
      'const saved = async /*\n*/ function task() { helper(); }\nfunction run() { task(); }';
    parse(source, { sourceType: 'script' });
    await assertCachedCalls({ [file]: source }, [
      fn('task') + ' -> ' + fn('helper'),
      fn('run') + ' -> ' + fn('task'),
    ]);
  });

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
      'function* g() { (yield) => yield(); }',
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

for (const ext of ['js', 'ts', 'tsx']) {
  it('keeps split let declarations and their identifier ranges in ' + ext, async () => {
    const provider = ext === 'js' ? javascriptProvider : typescriptProvider;
    const parser = await createParserForLanguage(provider.id, 'app.' + ext);
    for (const gap of ['\n', '\r\n', ' // π\n', ' /* note */\n', '\n/* note */ ', '\u2028']) {
      const source = 'let' + gap + 'run = fn;';
      assert.equal(
        parse(source, { sourceType: 'module' }).program.body[0]?.type,
        'VariableDeclaration',
      );
      const raw = parser.parse(source);
      const tree = provider.recoverParseTree?.(raw, source) ?? raw;
      const [binding] = tree.rootNode.descendantsOfType('variable_declarator');
      const name = binding?.childForFieldName('name');
      assert.equal(name?.startIndex, source.indexOf('run'), source);
      assert.equal(name?.text, 'run');
      assert.equal(binding?.parent?.firstChild?.type, 'let');
      assert.equal(tree.rootNode.hasError, false);
      assert.equal(provider.recoverParseTree?.(tree, source), tree);
      if (gap.includes('/'))
        assert.equal(tree.rootNode.descendantsOfType('comment')[0]?.text, gap.trim());
    }
    for (const source of [
      'var let = 0; a + let\nrun = fn;',
      'if (ready) let\nrun = fn;',
      'while (ready) let\nrun = fn;',
      'if (ready) use(); else let /*\n*/run = fn;',
      'let\n+ x;',
      'let\n(fn);',
    ]) {
      parse(source, { sourceType: 'script' });
      const raw = parser.parse(source);
      const tree = provider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.descendantsOfType('lexical_declaration').length, 0, source);
    }
  });
}

for (const ext of ['ts', 'tsx']) {
  it('accepts contextual let names without changing assertions in ' + ext, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, 'app.' + ext);
    for (const name of ['as', 'satisfies', 'of']) {
      for (const source of [
        'let ' + name + ' = 100;',
        'let ' + name + ': number;',
        'for(let ' + name + ' of list) use(' + name + ');',
        'for(let ' + name + ' in table) use(' + name + ');',
        'for(let ' + name + ' = 0; ' + name + ' < 2; ' + name + '++) use(' + name + ');',
      ]) {
        const raw = parser.parse(source);
        const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
        const at = source.indexOf('let ') + 4;
        const word = tree.rootNode.descendantForIndex(at);
        assert.equal(tree.rootNode.hasError, false, source);
        assert.equal(word.type, 'identifier', source);
        assert.equal(word.text, name);
        assert.equal(typescriptProvider.recoverParseTree?.(tree, source), tree);
      }
    }
    for (const source of [
      'if (let as T) run();',
      'if (let satisfies T) run();',
      'let as = ;',
      'a + let as = value;',
    ]) {
      const raw = parser.parse(source);
      assert.equal(typescriptProvider.recoverParseTree?.(raw, source), raw, source);
    }
  });
}
