import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../../dist/core/ingestion/languages/typescript.js';

// CallExpression text and order from the compiler. Include the two distinct
// invocations of a returned value even when they have the same start.
const expressions: [string, string[]][] = [
  ['a + make<number>()', ['make<number>()']],
  ['a + make<T>() + make<T>()', ['make<T>()', 'make<T>()']],
  ['a + make<T>()!()', ['make<T>()!()', 'make<T>()']],
  ['a + make!<T>(v)', ['make!<T>(v)']],
  ['a + make!()', ['make!()']],
  ['a + kit.make!.go()', ['kit.make!.go()']],
  ['a || make<T>()!.go<U>(v)', ['make<T>()!.go<U>(v)', 'make<T>()']],
  ['a < typeof kit[k]!()', ['kit[k]!()']],
  ['(a + make)!()', ['(a + make)!()']],
  ['a != make(v)', ['make(v)']],
  ['a !== make(v)', ['make(v)']],
  ['apply(4) + make<number>()(5)', ['apply(4)', 'make<number>()(5)', 'make<number>()']],
  ['a + kit.make<T, U>(v)', ['kit.make<T, U>(v)']],
  ['a + b * make<T[]>(v)', ['make<T[]>(v)']],
  ['a + make<T>() + kit.other<U>()', ['make<T>()', 'kit.other<U>()']],
  ['a + make<T extends X ? T : X> /* note */ (v)', ['make<T extends X ? T : X> /* note */ (v)']],
  ['a + make < T >\n(v)', ['make < T >\n(v)']],
  ['a + (make<T>()(5))', ['make<T>()(5)', 'make<T>()']],
  ['a + typeof make<T>()', ['make<T>()']],
  ['a + !make<T>()', ['make<T>()']],
  ['a + await /* note */ make<T>()', ['make<T>()']],
  ['a + make<T>(v).go<U>(x)', ['make<T>(v).go<U>(x)', 'make<T>(v)']],
  ['a < typeof make<T>()', ['make<T>()']],
  ['a < make<() => T>(x)', ['make<() => T>(x)']],
  ['a < make<T | U>(x)', ['make<T | U>(x)']],
  ['a < kit.make<[T, U]>(x)', ['kit.make<[T, U]>(x)']],
  ['a < make<(T)>(x)', ['make<(T)>(x)']],
  ['a < make<A + B>(x)', []],
  ['a < make<(b && c)>(x)', []],
  ['a < make<(b + c)>(x) || a + run<T>()', ['run<T>()']],
  ['a < typeof kit[k]<X, Y>(v)', ['kit[k]<X, Y>(v)']],
  ['a < typeof kit[k]<X, Y>(v).go<U>(v)', ['kit[k]<X, Y>(v).go<U>(v)', 'kit[k]<X, Y>(v)']],
  ['a<typeof make<T>>()', ['a<typeof make<T>>()']],
  ['a < typeof kit[k] > (v)', ['a < typeof kit[k] > (v)']],
  ['make<T>(v) + a', ['make<T>(v)']],
  ['a + make < n && n > (v)', []],
  ['a + make < n > +v', []],
  ['a + make < n > v', []],
];

for (const file of ['calls.ts', 'calls.tsx']) {
  test(
    'preserves the callee, type arguments and spans in binary expressions in ' + file,
    async () => {
      const parser = await createParserForLanguage(typescriptProvider.id, file);
      for (const [expression, expected] of expressions) {
        const source = "const π = '🕰'; async function f() { return " + expression + '; }';
        const raw = parser.parse(source);
        const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
        assert.equal(tree.rootNode.hasError, false, expression);
        const calls = tree.rootNode.descendantsOfType('call_expression');
        const offsets = new Map<string, number>();
        assert.deepEqual(
          calls.map((call) => [call.startIndex, call.endIndex, call.text]),
          expected.map((text) => {
            const start = source.indexOf(text, offsets.get(text) ?? 0);
            offsets.set(text, start + text.length);
            return [start, start + text.length, text];
          }),
          expression,
        );
        for (const call of calls) {
          assert.ok(
            !['binary_expression', 'unary_expression', 'await_expression'].includes(
              call.childForFieldName('function')!.type,
            ),
          );
          if (!call.text.includes('<') || call.text.endsWith('(5)') || call.text.endsWith('!()'))
            continue;
          assert.equal(call.childForFieldName('type_arguments')?.type, 'type_arguments');
        }
      }
      const invalid = 'const result = a + make<T>(;';
      const broken = parser.parse(invalid);
      assert.equal(
        (typescriptProvider.recoverParseTree?.(broken, invalid) ?? broken).rootNode.hasError,
        true,
      );
    },
  );
}

for (const file of ['calls.ts', 'calls.tsx']) {
  test('keeps specialized tags distinct from comparisons in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    for (const text of [
      'fn<number>`value=${x}`',
      '(fn<number>)`value`',
      'kit.method<T, U>`value`',
      'fn<Promise<T>>`nested`',
      'fn<T[]> /* note */ `value`',
      'fn<T | U>`value`',
    ]) {
      const source = "const π = '🕰'; const result = a + " + text + ';';
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.hasError, false, source);
      const calls = tree.rootNode.descendantsOfType('call_expression');
      const start = source.indexOf(text);
      assert.deepEqual(
        calls.map((c) => [c.startIndex, c.endIndex, c.text]),
        [[start, start + text.length, text]],
        source,
      );
      assert.equal(calls[0].childForFieldName('arguments')?.type, 'template_string');
      assert.equal(calls[0].descendantsOfType('type_arguments').length > 0, true);
    }
    const comparison = 'const result = a < b + c > `text`;';
    const raw = parser.parse(comparison);
    const tree = typescriptProvider.recoverParseTree?.(raw, comparison) ?? raw;
    assert.equal(tree.rootNode.hasError, false);
    assert.deepEqual(tree.rootNode.descendantsOfType('call_expression'), []);
  });
}

test('selects the declared template overload and receiver after replay', async () => {
  const fn = 'Function:app.ts:';
  const numeric = ['generic', 'explicit', 'saved', 'grouped'];
  const text = ['implicit', 'ordinary'];
  await assertCachedCalls(
    {
      'app.ts': `class TextValue { read(){ return 'text'; } }
class Numeric { read(){ return 1; } }
function select(strings: TemplateStringsArray): TextValue;
function select<T>(strings: TemplateStringsArray): Numeric;
function select<T>(strings: TemplateStringsArray): Numeric | TextValue { return new Numeric(); }
function generic() { return select<number>\`arg\`.read(); }
function explicit() { return (select<number>)\`arg\`.read(); }
function implicit() { return select\`arg\`.read(); }
function saved() { const value = select<number>\`arg\`; return value.read(); }
function grouped() { const value = (select<number>)\`arg\`; return value.read(); }
function ordinary() { const value = select\`arg\`; return value.read(); }
class Kit { method<T>(strings: TemplateStringsArray, value: T){return value;} }
function member(kit: Kit, n: number) { return n + kit.method<number>\`value=\${n}\`; }
function groupedMember(kit: Kit, n: number) { return (kit.method<number>)\`value=\${n}\`; }`,
    },
    [
      fn + 'select -> Class:app.ts:Numeric',
      ...[...numeric, ...text].map((name) => fn + name + ' -> ' + fn + 'select'),
      ...numeric.map((name) => fn + name + ' -> Method:app.ts:Numeric.read#0'),
      ...text.map((name) => fn + name + ' -> Method:app.ts:TextValue.read#0'),
      fn + 'member -> Method:app.ts:Kit.method#2',
      fn + 'groupedMember -> Method:app.ts:Kit.method#2',
    ],
  );
});

test('keeps JavaScript comparisons as comparisons', async () => {
  const parser = await createParserForLanguage(javascriptProvider.id, 'calls.js');
  const source = 'const result = a + make < n > (v); const other = fn < T > `text`;';
  const raw = parser.parse(source);
  const tree = javascriptProvider.recoverParseTree?.(raw, source) ?? raw;
  assert.equal(tree.rootNode.hasError, false);
  assert.deepEqual(tree.rootNode.descendantsOfType('call_expression'), []);
});
