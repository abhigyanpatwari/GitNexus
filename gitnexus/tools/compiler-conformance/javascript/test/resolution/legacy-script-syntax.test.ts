import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parse } from '@babel/parser';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../../dist/core/ingestion/languages/typescript.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('ignores HTML close comments after multiline comments and keeps real decrement comparisons', async () => {
  const source = `function decoy() {}
function marker() {}
function test() {
  let x = 0;
  x/* line
  */ /**/ -->decoy()
  marker();
}
function compare(x) { return x/**/-->decoy(); }
function literal() { return "/*\\n*/-->decoy()"; }`;
  parse(source, { sourceType: 'script' });
  await assertCachedCalls({ 'input.js': source }, [
    'Function:input.js:test -> Function:input.js:marker',
    'Function:input.js:compare -> Function:input.js:decoy',
  ]);
});

// ECMA-262 B.1.1
it('preserves line boundaries and source spans around HTML close comments', async () => {
  const parser = await createParserForLanguage(javascriptProvider.id, 'input.js');
  for (const line of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
    for (const prefix of ['x/*' + line + '*/', 'x' + line, 'x/*' + line + '*/ /**/ /*gap*/']) {
      const text = prefix + '-->decoy()' + line + 'live()';
      parse(text, { sourceType: 'script' });
      const raw = parser.parse(text);
      const tree = javascriptProvider.recoverParseTree?.(raw, text) ?? raw;
      assert.ok(!tree.rootNode.hasError, JSON.stringify(text));
      assert.deepEqual(
        tree.rootNode.descendantsOfType('html_comment').map((node) => node.text),
        ['-->decoy()'],
        JSON.stringify(text),
      );
      assert.deepEqual(
        tree.rootNode
          .descendantsOfType('call_expression')
          .map((node) => [node.text, node.startIndex]),
        [['live()', text.indexOf('live()')]],
      );
      assert.equal(javascriptProvider.recoverParseTree?.(tree, text), tree);
    }
  }
});

it('ends HTML open comments at the first line terminator without shifting live calls', async () => {
  const parser = await createParserForLanguage(javascriptProvider.id, 'input.js');
  for (const line of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
    for (const prefix of ['', 'const s = "👀<!--"; /* <!-- */ ', '// <!-- hidden\n']) {
      const text = prefix + '<!--decoy()' + line + 'live()';
      parse(text, { sourceType: 'script' });
      const raw = parser.parse(text);
      const tree = javascriptProvider.recoverParseTree?.(raw, text) ?? raw;
      const start = text.indexOf('live()');
      assert.ok(!tree.rootNode.hasError, JSON.stringify(text));
      assert.deepEqual(
        tree.rootNode
          .descendantsOfType('call_expression')
          .map((node) => [node.text, node.startIndex, node.endIndex]),
        [['live()', start, text.length]],
      );
      assert.equal(javascriptProvider.recoverParseTree?.(tree, text), tree);
    }
  }
  for (const prefix of ['const s = "<!--";', '/* <!-- */', '// <!--']) {
    const text = prefix + '\rlive()';
    const raw = parser.parse(text);
    assert.equal(javascriptProvider.recoverParseTree?.(raw, text), raw);
  }
  await assertCachedCalls(
    {
      'input.js':
        'function first(){} function last(){} function decoy(){}\n' +
        'function test(){<!--decoy()\rfirst();\r<!--decoy()\rlast();\n}',
    },
    [
      'Function:input.js:test -> Function:input.js:first',
      'Function:input.js:test -> Function:input.js:last',
    ],
  );
});

it('retains the original calls in non-strict assignment and iteration targets', async () => {
  const source = `function async() {}
function invoke() {}
function assign() { async() = 1; }
function update() { invoke() += 1; }
function keys() { for (invoke() in [1]) {} }
function values() { for (async() of [1]) {} }
function membership(obj) { if (invoke() in obj) async(); }`;
  parse(source, { sourceType: 'script' });
  await assertCachedCalls({ 'input.js': source }, [
    'Function:input.js:assign -> Function:input.js:async',
    'Function:input.js:update -> Function:input.js:invoke',
    'Function:input.js:keys -> Function:input.js:invoke',
    'Function:input.js:values -> Function:input.js:async',
    'Function:input.js:membership -> Function:input.js:invoke',
    'Function:input.js:membership -> Function:input.js:async',
  ]);
});

it('distinguishes loop targets from membership tests and standalone of identifiers', async () => {
  const parser = await createParserForLanguage(javascriptProvider.id, 'input.js');
  for (const [source, parent, target = 'probe()'] of [
    ['if (probe() in obj) mark(); invoke() = rhs();', 'binary_expression'],
    ['obj.for(probe() in obj); invoke() = rhs();', 'binary_expression'],
    ['probe() in obj; class C { field\n*iterate() {} }', 'binary_expression'],
    ['probe()\nof; invoke() = rhs();', 'expression_statement'],
    [
      'for /* gap */ (/* gap */ invoke() in obj) {} if (probe() in obj) mark();',
      'binary_expression',
    ],
    [
      'async function f() { for (key() in obj) {} for await (probe() of obj) {} }',
      'parenthesized_expression',
    ],
    [
      'async function f() { for (key() in obj) {} for await (async() of obj) {} probe() = 1; }',
      'parenthesized_expression',
    ],
    [
      'async function f() { for (key() in obj) {} for (async() of obj) {} probe(x) = 1; }',
      'parenthesized_expression',
      'probe(x)',
    ],
    [
      'async function f() { for (key() in obj) {} for (async() of obj) {} obj.probe() = 1; }',
      'parenthesized_expression',
      'obj.probe()',
    ],
  ]) {
    parse(source, { sourceType: 'script' });
    const raw = parser.parse(source);
    const tree = javascriptProvider.recoverParseTree?.(raw, source) ?? raw;
    assert.equal(tree.rootNode.hasError, false, source);
    const start = source.indexOf(target);
    const probe = tree.rootNode.descendantForIndex(start, start + target.length);
    assert.equal(probe.type, 'call_expression', source);
    assert.equal(probe.text, target, source);
    assert.equal(probe.parent?.type, parent, source);
    assert.equal(javascriptProvider.recoverParseTree?.(tree, source), tree);
  }
});

// ECMA-262 B.3.9
it('recovers call assignment targets only in permitted non-strict contexts', async () => {
  const parser = await createParserForLanguage(javascriptProvider.id, 'input.js');
  for (const target of ['invoke()', 'async()', 'obj.method(1)']) {
    for (const body of [
      target + ' = rhs();',
      target + ' /* gap */ += 1;',
      target + ' **= 1;',
      'for (' + target + ' in [1]) {}',
      'for (' + target + ' of [1]) {}',
      'async function stream() { for await (' + target + ' of entries) {} }',
    ]) {
      parse(body, { sourceType: 'script' });
      const tree = parser.parse(body);
      const fixed = javascriptProvider.recoverParseTree?.(tree, body) ?? tree;
      assert.equal(fixed.rootNode.hasError, false, body);
      const expected = [target];
      if (body.includes('rhs()')) expected.push('rhs()');
      assert.deepEqual(
        fixed.rootNode
          .descendantsOfType('call_expression')
          .map((call) => [call.text, call.startIndex, call.endIndex]),
        expected.map((call) => [call, body.indexOf(call), body.indexOf(call) + call.length]),
        body,
      );
      assert.equal(javascriptProvider.recoverParseTree?.(fixed, body), fixed);
    }
  }
  for (const invalid of [
    "'use strict'; invoke() = 1;",
    'function f() { "use strict"; invoke() = 1; }',
    'export function f() { invoke() = 1; }',
    'class C { m() { invoke() = 1; } }',
    "import('./live.js') = 1;",
    "import('./live.js') += 1;",
    'tag`text` = 1;',
    'invoke()`` += 1;',
    'invoke?.() = 1;',
    'obj?.method() = 1;',
    'invoke() &&= 1;',
    'invoke() ||= 1;',
    'invoke() ??= 1;',
    'async function f() { for await (invoke() in obj) {} }',
    'new C() = 1;',
  ]) {
    assert.throws(
      () => parse(invalid, { sourceType: invalid.startsWith('export') ? 'module' : 'script' }),
      SyntaxError,
    );
    const original = parser.parse(invalid);
    assert.equal(javascriptProvider.recoverParseTree?.(original, invalid), original, invalid);
  }
  const typed = await createParserForLanguage(typescriptProvider.id, 'input.ts');
  const text = 'invoke() = value;';
  const original = typed.parse(text);
  assert.equal(typescriptProvider.recoverParseTree?.(original, text), original);
});

it('keeps strict directives after HTML comments in the directive prologue', async () => {
  const parser = await createParserForLanguage(javascriptProvider.id, 'input.js');
  for (const marker of ['<!--', '-->']) {
    const comment = marker + ' ignored\n';
    const body = comment + '"use strict"; invoke() = 1;';
    for (const invalid of [body, 'function body(){\n' + body + '}']) {
      assert.throws(() => parse(invalid, { sourceType: 'script' }), SyntaxError);
      const raw = parser.parse(invalid);
      assert.ok(raw.rootNode.hasError);
      assert.equal(javascriptProvider.recoverParseTree?.(raw, invalid), raw);
    }
    const valid = comment + 'invoke() = 1;';
    parse(valid, { sourceType: 'script' });
    const raw = parser.parse(valid);
    assert.equal(javascriptProvider.recoverParseTree?.(raw, valid).rootNode.hasError, false);
  }
});

it('treats an HTML open marker following a declaration as a Script comment', async () => {
  const parser = await createParserForLanguage(javascriptProvider.id, 'input.js');
  for (const line of ['\r', '\n', '\r\n', '\u2028', '\u2029']) {
    const text = 'function before(){}\n<!--decoy()' + line + 'function live(){safe()}';
    const expected = parse(text, { sourceType: 'script' }).program.body[1];
    const raw = parser.parse(text);
    const tree = javascriptProvider.recoverParseTree?.(raw, text) ?? raw;
    assert.equal(tree.rootNode.hasError, false);
    assert.deepEqual(
      tree.rootNode.descendantsOfType('call_expression').map((n) => n.text),
      ['safe()'],
    );
    const live = tree.rootNode.descendantsOfType('function_declaration')[1];
    assert.equal(live?.startIndex, expected?.start);
    assert.equal(live?.endIndex, expected?.end);
    assert.equal(javascriptProvider.recoverParseTree?.(tree, text), tree);
  }
  const comparison = 'export function compare(x,counter){return x<!--counter;}';
  parse(comparison, { sourceType: 'module' });
  const raw = parser.parse(comparison);
  assert.equal(javascriptProvider.recoverParseTree?.(raw, comparison), raw);
  await assertCachedCalls(
    {
      'input.js':
        'function decoy(){} function live(){}\nfunction test(){if(true){}\n<!--decoy()\rlive();\n}',
    },
    ['Function:input.js:test -> Function:input.js:live'],
  );
});

it('distinguishes imports and assignment targets inside a split HTML comment from real code', async () => {
  const parser = await createParserForLanguage(javascriptProvider.id, 'input.js');
  for (const comment of [
    'decoy() = rhs()',
    'decoy(); export function ghost(){}',
    'decoy(); import other from "x"',
  ]) {
    const text = 'function before(){}\n<!--' + comment + '\nlive() = value();';
    parse(text, { sourceType: 'script' });
    const raw = parser.parse(text);
    const tree = javascriptProvider.recoverParseTree?.(raw, text) ?? raw;
    assert.equal(tree.rootNode.hasError, false, text);
    assert.deepEqual(
      tree.rootNode.descendantsOfType('call_expression').map((call) => call.text),
      ['live()', 'value()'],
    );
    assert.deepEqual(tree.rootNode.descendantsOfType(['import_statement', 'export_statement']), []);
    assert.equal(javascriptProvider.recoverParseTree?.(tree, text), tree);
  }
  for (const text of [
    'export function before(){}\n<!--decoy()\nlive();',
    'function before(){}\n<!--decoy()\nimport other from "x";',
    '"use strict"; function before(){}\n<!--decoy() = rhs()\nlive() = value();',
  ]) {
    assert.throws(
      () => parse(text, { sourceType: text.startsWith('"') ? 'script' : 'module' }),
      SyntaxError,
    );
    const raw = parser.parse(text);
    assert.equal(javascriptProvider.recoverParseTree?.(raw, text), raw, text);
  }
});

it('checks assignment targets only after finding the end of a legacy comment', async () => {
  const parser = await createParserForLanguage(javascriptProvider.id, 'script.js');
  for (const marker of ['<!--', '-->']) {
    for (const hidden of [
      'decoy() = rhs()',
      'decoy(); export function ghost(){}',
      'decoy(); import other from "x"',
    ]) {
      const source = 'function before(){}\n' + marker + hidden + '\rlive() = value();';
      parse(source, { sourceType: 'script' });
      const raw = parser.parse(source);
      const tree = javascriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.hasError, false, source);
      const calls = tree.rootNode.descendantsOfType('call_expression');
      assert.deepEqual(
        calls.map((node) => [node.startIndex, node.text]),
        [
          [source.indexOf('live()'), 'live()'],
          [source.indexOf('value()'), 'value()'],
        ],
      );
      assert.equal(javascriptProvider.recoverParseTree?.(tree, source), tree);
    }
  }
});
