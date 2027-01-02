import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { compilerReport } from '../../compiler-report.mjs';
import { assertTypeScriptRejections } from './invalid-syntax.js';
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
  ['make<typeof read()>(x)', ['read()']],
  ['a + make</* first */ typeof /* operand */ api.read()>(x)', ['api.read()']],
  ['make<typeof api?.field>(x)', []],
  ['make<typeof api[k]()>(x)', ['api[k]()']],
  ['make<typeof api.read>(x)', ['make<typeof api.read>(x)']],
  ['fn<typeof x?.[k]>(x) || q + run<T>()', ['run<T>()']],
  ['fn<typeof x?.[0]>(x) || q + run<T>()', ['run<T>()']],
  ['fn<typeof x?.[read()]>(x) || q + run<T>()', ['read()', 'run<T>()']],
  ['fn<typeof x?.[k] && B>`v` || q + run<T>()', ['run<T>()']],
  ['fn<typeof x /* gap */ ?. [k]>`v` || q + run<T>()', ['run<T>()']],
  ['p < fn<typeof x[k].b>`v` || q + run<T>()', ['run<T>()']],
  ['fn<typeof x[k]?.b(c)>(x) || q + run<T>()', ['x[k]?.b(c)', 'run<T>()']],
  ['fn<typeof x[k]?.[j]>`v` || q + run<T>()', ['run<T>()']],
  ['fn<typeof x.a?.[k]>`v` || q + run<T>()', ['run<T>()']],
  ['fn<typeof x[k?.b]>(x) || q + run<T>()', ['run<T>()']],
  ['fn<typeof x[read()]>(x) || q + run<T>()', ['read()', 'run<T>()']],
  ['fn<typeof x[typeof read()]>(x) || q + run<T>()', ['read()', 'run<T>()']],
  ['fn<a[k].b[c]>`v` || q + run<T>()', ['run<T>()']],
  ['fn<a[k].b<T>>`v` || q + run<T>()', ['run<T>()']],
  ['fn<typeof x[k] | typeof y?.z>`v` || q + run<T>()', ['run<T>()']],
  ['p + fn<typeof x.a | typeof y?.b>(v).go() || q + run<T>()', ['(v).go()', 'run<T>()']],
  ['p + fn<typeof f<T[k] && B>>(v).go() || q + run<T>()', ['(v).go()', 'run<T>()']],
  ['fn<typeof x[+1]>(v) || q + run<T>()', ['run<T>()']],
  ['fn<typeof x[-1]>(v) || q + run<T>()', ['fn<typeof x[-1]>(v)', 'run<T>()']],
  ['fn<typeof obj[K]>(x)', ['fn<typeof obj[K]>(x)']],
  ['fn<typeof f<T[k] & B>>(x)', ['fn<typeof f<T[k] & B>>(x)']],
  ['a < typeof api?.read<T>()', ['api?.read<T>()']],
  ['a < make<read()>(x) || b + run<T>()', ['read()', 'run<T>()']],
  ['fn<typeof read()>`value` || b + run<T>()', ['read()', 'run<T>()']],
  ['fn<typeof obj?.field>`value`', []],
  ['a < make<A | B | C>(x)', ['make<A | B | C>(x)']],
  ['a < make<A | B & C>(x)', ['make<A | B & C>(x)']],
  ['p & a < make<A | B>(x)', ['make<A | B>(x)']],
  ['p | a < fn<A | B>(x) & r < t<C | D>(y)', ['fn<A | B>(x)', 't<C | D>(y)']],
  ['a < fn<A | B & C>(x) | q | r | s > (z)', ['fn<A | B & C>(x)']],
  ['a < make<A<B>[]>(x)', ['make<A<B>[]>(x)']],
  ['() => a < make<A<B>[]>(x)', ['make<A<B>[]>(x)']],
  ['a < make<new (x: T) => U>(x)', ['make<new (x: T) => U>(x)']],
  ['a < make<A | read()>(x) || b + run<T>()', ['read()', 'run<T>()']],
  ['a < make<read() | B>(x) || b + run<T>()', ['read()', 'run<T>()']],
  ['a < read() > `value` || b + run<T>()', ['read()', 'run<T>()']],
  ['a < b || c > `value` || b + run<T>()', ['run<T>()']],
  ['fn<A, T[k] && B>`v` || q + run<T>()', ['run<T>()']],
  ['fn<T[k] || B, C>`v` || q + run<T>()', ['run<T>()']],
  ['fn<T[A[k] && B]>`v` || q + run<T>()', ['run<T>()']],
  ['fn<T[(A || B)][k]>`v` || q + run<T>()', ['run<T>()']],
  ['fn<a[k].b>`v` || q + run<T>()', ['run<T>()']],
  ['a < b | read() > `value` || b + run<T>()', ['read()', 'run<T>()']],
  ['a < b ? c : d > `value` || b + run<T>()', ['run<T>()']],
  ['a < make<<T>(x: T) => T>(x)', ['make<<T>(x: T) => T>(x)']],
  ['a + make<<T extends U>(x: T) => T>(x)', ['make<<T extends U>(x: T) => T>(x)']],
  ['a << b > (x) || b + run<T>()', ['run<T>()']],
  ['a << b > (x) || (() => x) > (v) || q + run<Y>()', ['run<Y>()']],
  ['a < make<A + B>(x)', []],
  ['a < make<(b && c)>(x)', []],
  ['a < make<(b + c)>(x) || a + run<T>()', ['run<T>()']],
  ['a < typeof kit[k]<X, Y>(v)', ['kit[k]<X, Y>(v)']],
  ['a < typeof kit[k]<X, Y>(v).go<U>(v)', ['kit[k]<X, Y>(v).go<U>(v)', 'kit[k]<X, Y>(v)']],
  ['a<typeof make<T>>()', ['a<typeof make<T>>()']],
  ['a < typeof kit[k] > (v)', ['a < typeof kit[k] > (v)']],
  ['make<T>(v) + a', ['make<T>(v)']],
  ['fn<T[k] && B>(x)', []],
  ['fn<F<T> || B>(x).go()', ['(x).go()']],
  ['fn<(T) /* note */ || B>(x) || a + run<T>()', ['run<T>()']],
  ['fn<typeof obj.fn && B>`value` || a + run<T>()', ['run<T>()']],
  ['fn<A, T[k] && B>(x) || a + run<T>()', ['run<T>()']],
  ['fn<T[A[k] && B]>(x) || a + run<T>()', ['run<T>()']],
  ['fn<T[A[k] & B]>(x) || a + run<T>()', ['fn<T[A[k] & B]>(x)', 'run<T>()']],
  [
    'fn<T[k] && B>(x) || read<typeof O[k] | typeof P[k]>(x)',
    ['read<typeof O[k] | typeof P[k]>(x)'],
  ],
  ['fn<T[k] & B>(x) || a + run<T>()', ['fn<T[k] & B>(x)', 'run<T>()']],
  ['fn<"&&" | B>(x)', ['fn<"&&" | B>(x)']],
  ['fn<T /* || */ & B>(x)', ['fn<T /* || */ & B>(x)']],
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
      for (const invalid of [
        'const result = a + make<T>(;',
        'const result = fn<typeof x?.[]>(x) || q + run<T>();',
        'const result = fn<typeof f<T[k] && >>(x) || q + run<T>();',
        'const broken = ; const result = fn<typeof read()>`value` || a + run<T>();',
      ]) {
        const broken = parser.parse(invalid);
        assert.equal(
          (typescriptProvider.recoverParseTree?.(broken, invalid) ?? broken).rootNode.hasError,
          true,
          invalid,
        );
      }
    },
  );
}

for (const file of ['calls.ts', 'calls.tsx']) {
  test('separates comparison arguments before unary signs in ' + file, async () => {
    const caller = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        'api.ts': `class Single { read() { return 'one'; } }
class Pair { read() { return 2; } }
export function select(first: boolean): Single;
export function select(first: boolean, second: boolean): Pair;
export function select(first: boolean, second?: boolean): Single | Pair { throw first; }`,
        [file]: `import { select } from './api.js';
function id<T, U>(x: boolean) { return x; }
export function plus(g: number, A: number, B: number) { return select(g < A, B > +(7)).read(); }
export function minus(g: number, A: number, B: number) { return select(g<A,B> /* 🧪 */ -7).read(); }
export function typed() { return select(id<number, boolean>(true)).read(); }
export function single(g: number, A: number) { return select(g < A).read(); }`,
      },
      [
        ...['plus', 'minus', 'typed', 'single'].map(
          (name) => caller + name + ' -> Function:api.ts:select',
        ),
        ...['plus', 'minus'].map((name) => caller + name + ' -> Method:api.ts:Pair.read#0'),
        ...['typed', 'single'].map((name) => caller + name + ' -> Method:api.ts:Single.read#0'),
        caller + 'typed -> ' + caller + 'id',
      ],
      ({ repoPath, usedWorkerPool }) => {
        if (!usedWorkerPool) return;
        assert.deepEqual(
          compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
          [
            'api.ts#2:13',
            'api.ts#4:7',
            'api.ts#2:13',
            'api.ts#4:7',
            'api.ts#1:15',
            'api.ts#3:7',
            file + '#2:0',
            'api.ts#1:15',
            'api.ts#3:7',
          ],
        );
      },
    );
  });

  test('preserves an import type in the first call argument in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    for (const [type, args] of [
      ["typeof import('./api.js')", '()'],
      ["typeof /* 🧪 */ import('./api.js')", '(0)'],
      ["typeof import('./api.js')['load']", '(value)'],
      ["typeof import('./api.js'), Map<number, string>", '()'],
      ["typeof import('./api.js') | number", '()'],
      ["typeof import('./api.js') & {}", '(0)'],
      ["import('./api.js').Item", '()'],
    ]) {
      const call = 'load<' + type + '>' + args;
      const source = 'async function read() { return { ...(await ' + call + ') }; }';
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      const at = source.indexOf(call);
      const node = tree.rootNode.namedDescendantForIndex(at, at + call.length);
      assert.equal(tree.rootNode.hasError, false, source);
      assert.equal(node.type, 'call_expression', source);
      assert.equal(node.text, call);
      assert.equal(node.childForFieldName('function')?.text, 'load');
      assert.equal(node.childForFieldName('type_arguments')?.text, '<' + type + '>');
      const [specifier] = node.descendantsOfType('string');
      assert.equal(specifier?.startIndex, source.indexOf("'./api.js'"));
      assert.equal(typescriptProvider.recoverParseTree?.(tree, source), tree);
    }
    for (const comparison of [
      "n < typeof import('./api.js') > other",
      "n < typeof import('./api.js') > +other",
      "n < typeof import('./api.js') | n > other",
      "n < typeof import('./api.js'), n > +other",
      "n < typeof import('./api.js') || other",
      'n < typeof import(path) > (other)',
      "n < typeof import('./api.js') && n > (other)",
    ]) {
      const raw = parser.parse(comparison);
      const checked = typescriptProvider.recoverParseTree?.(raw, comparison) ?? raw;
      if (comparison.includes(',')) {
        // The grammar reads both operands as a single type argument list.
        assert.equal(checked.rootNode.hasError, false);
        assert.deepEqual(
          checked.rootNode.descendantsOfType('binary_expression').map((node) => node.text),
          ["n < typeof import('./api.js')", 'n > +other'],
        );
        assert.equal(checked.rootNode.descendantsOfType('type_arguments').length, 0);
        assert.equal(typescriptProvider.recoverParseTree?.(checked, comparison), checked);
      } else assert.equal(checked, raw, comparison);
      const valid = "load<typeof import('./real.js')>()";
      const source = comparison + '; ' + valid + ';';
      const mixed = parser.parse(source);
      const root = (typescriptProvider.recoverParseTree?.(mixed, source) ?? mixed).rootNode;
      assert.equal(root.hasError, false, source);
      assert.deepEqual(
        root.descendantsOfType('type_arguments').map((args) => args.parent?.text),
        [valid],
      );
    }
    await assertCachedCalls(
      {
        'api.ts': 'export function load() {}',
        [file]: `function load<T>(x?: unknown) { return x as T; }
export async function read() { return await load<typeof import('./api.js')>(); }
export function apply() { return load<typeof import('./api.js')>(0); }`,
      },
      [
        'Function:' + file + ':read -> Function:' + file + ':load',
        'Function:' + file + ':apply -> Function:' + file + ':load',
      ],
      ({ graph }) => {
        const imports = Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
          edge.sourceId,
          edge.targetId,
          edge.reason?.endsWith('(deferred)'),
        ]);
        assert.deepEqual(imports, [['File:' + file, 'File:api.ts', false]]);
      },
    );
  });

  test('specializes local callees without executing their import types in ' + file, async () => {
    // The compiler emits seven invocations. The eighth expression returns load itself.
    const fn = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        'api.ts': 'export function load() {}',
        'extra.ts': 'export const height = 4;',
        'box.cts': 'class Box { read() {} } export = Box;',
        [file]: `function load<T, U = unknown>(x?: U) { return x as unknown as T; }
export async function many() { return await load<typeof import('./api.js'), number>(1); }
export async function joined() { return await load<typeof import('./api.js') | typeof import('./extra.js')>(); }
export async function both() { return await load<typeof import('./api.js') & { current: number }>(); }
export async function optional() { return await load<typeof import('./api.js')>?.(); }
export async function tag() { return await load<typeof import('./api.js')>\`ok\`; }
export async function group() { return await (load<typeof import('./api.js')>)(); }
export async function specialized() { return await load<typeof import('./api.js')>; }
export function bare() { return load<import('./box.cjs')>(); }`,
      },
      ['many', 'joined', 'both', 'optional', 'tag', 'group', 'bare'].map(
        (name) => fn + name + ' -> ' + fn + 'load',
      ),
      ({ graph }) => {
        const imports = Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
          edge.sourceId,
          edge.targetId,
          edge.reason,
        ]).sort();
        assert.deepEqual(
          imports,
          ['api.ts', 'box.cts', 'extra.ts'].map((name) => [
            'File:' + file,
            'File:' + name,
            'typescript-scope: import (type-only)',
          ]),
        );
      },
    );
  });

  test('keeps bare constructors separate from less-than comparisons in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    // TypeScript parserConstructorAmbiguity1, 2 and 4 parse these as comparisons.
    for (const source of [
      'new Date<A;',
      'new Date<A',
      'new Date<A ? B : C',
      'new Date /* stamp */ < limit()',
      'new Date < get<number>()',
      'new Date < (limit())',
      'previous()\nnew Date < limit()',
      'previous()\nnew Date < other',
      'previous() // note\nnew Date < limit()',
      'new Date < (() => limit())()',
      "const π = '🕒'; new Date < limit()",
      'new Date < other && new Date < next()',
      'new Date</* gap */ limit()',
      'new Date < /t/.test(text)',
      ...(file.endsWith('.tsx') ? [] : ['new Date</t/.test(text)']),
    ]) {
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.hasError, false, source);
      if (source.startsWith('previous'))
        assert.equal(tree.rootNode.firstNamedChild?.firstNamedChild?.text, 'previous()', source);
      const values = tree.rootNode.descendantsOfType('new_expression');
      assert.deepEqual(
        values.map((node) => [node.startIndex, node.endIndex, node.text]),
        [...source.matchAll(/new Date/gu)].map(({ index }) => [index, index + 8, 'new Date']),
        source,
      );
      for (const node of values) assert.equal(node.childForFieldName('arguments'), null, source);
      assert.equal(typescriptProvider.recoverParseTree?.(tree, source), tree, source);
    }
    for (const source of [
      'new Time<T>()',
      'new Time < T > (value)',
      'new Time<T>',
      'new Time << bits',
      'new Time <= other',
      'new Time <',
      'new Time < missing(',
      'new Time < () => limit()',
      'new Time < x *= limit()',
      ...(file.endsWith('.tsx') ? ['new Time</t/.test(text)'] : []),
      'previous() new Time < limit()',
      'new Time < value; const bad = ;',
    ]) {
      const raw = parser.parse(source);
      assert.equal(typescriptProvider.recoverParseTree?.(raw, source), raw, source);
    }
  });

  test('resolves both sides of a constructor comparison after replay in ' + file, async () => {
    const api = `export class Time { valueOf() { return 1 } }
export function limit(): Time { throw 0 }
export function early() { return 1 }
export function late() { return 2 }`;
    const source = `import { Time, limit, early, late } from './api.js';
export function compare() {
  return new Time < limit() ? early() : late();
}
export function choose(other:Time) {
  return new Time < other ? early() : late();
}`;
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    const raw = parser.parse(source);
    const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
    assert.equal(tree.rootNode.hasError, false);
    const from = 'Function:' + file + ':';
    await assertCachedCalls(
      { 'api.ts': api, 'decoy.ts': api, [file]: source },
      [
        from + 'compare -> Function:api.ts:limit',
        ...['compare', 'choose'].flatMap((name) => [
          from + name + ' -> Class:api.ts:Time',
          from + name + ' -> Function:api.ts:early',
          from + name + ' -> Function:api.ts:late',
        ]),
      ],
      ({ repoPath, usedWorkerPool }) => {
        if (!usedWorkerPool) return;
        const sites = compilerReport(repoPath).publishedCalls;
        const calls = tree.rootNode.descendantsOfType(['new_expression', 'call_expression']);
        assert.deepEqual(
          calls.map(({ startPosition, endPosition }) => [
            `${startPosition.row + 1}:${startPosition.column}`,
            `${endPosition.row + 1}:${endPosition.column}`,
          ]),
          sites.map(({ start, end }) => [start, end]),
        );
        assert.deepEqual(
          sites.map(({ caller, start, end, target }) => [caller, start, end, target]),
          [
            [file + '#2:7', '3:9', '3:17', 'api.ts#1:7'],
            [file + '#2:7', '3:20', '3:27', 'api.ts#2:7'],
            [file + '#2:7', '3:30', '3:37', 'api.ts#3:7'],
            [file + '#2:7', '3:40', '3:46', 'api.ts#4:7'],
            [file + '#5:7', '6:9', '6:17', 'api.ts#1:7'],
            [file + '#5:7', '6:28', '6:35', 'api.ts#3:7'],
            [file + '#5:7', '6:38', '6:44', 'api.ts#4:7'],
          ],
        );
      },
    );
  });

  test('keeps the arguments of nested constructors with their owners in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    // The compiler distinguishes every NewExpression from a call on its result.
    for (const [expression, constructors, calls] of [
      ['new new F', ['new new F', 'new F'], []],
      ['new new F()().run()', ['new new F()()', 'new F()'], ['new new F()().run()']],
      ['new new F!()()', ['new new F!()()', 'new F!()'], []],
      ['new new F<T>()', ['new new F<T>()', 'new F<T>()'], []],
      ['new F!()', ['new F!()'], []],
      ['a + new F!()', ['new F!()'], []],
      ['new F! < other > x', ['new F!'], []],
      ['new new F<A, B>(x)!(y)', ['new new F<A, B>(x)!(y)', 'new F<A, B>(x)'], []],
      ['new F()?.(1)', ['new F()'], ['new F()?.(1)']],
      ['new F!()?.<T>()', ['new F!()'], ['new F!()?.<T>()']],
      [
        'new new F<A, B>(x)(y)?.(z)',
        ['new new F<A, B>(x)(y)', 'new F<A, B>(x)'],
        ['new new F<A, B>(x)(y)?.(z)'],
      ],
      [
        'use(new new F<A, B>(x)(y).run())',
        ['new new F<A, B>(x)(y)', 'new F<A, B>(x)'],
        ['use(new new F<A, B>(x)(y).run())', 'new new F<A, B>(x)(y).run()'],
      ],
      ['new new F<T>(x)(y)(z)', ['new new F<T>(x)(y)', 'new F<T>(x)'], ['new new F<T>(x)(y)(z)']],
      ['new new F()[key()]()', ['new new F()[key()]()', 'new F()'], ['key()']],
      ['new new F().C()', ['new new F().C()', 'new F()'], []],
      ['new /* gap */ new F()()', ['new /* gap */ new F()()', 'new F()'], []],
      ['new new new X(1)(2)(3)', ['new new new X(1)(2)(3)', 'new new X(1)(2)', 'new X(1)'], []],
      ['new (new F()())', ['new (new F()())', 'new F()'], ['new F()()']],
      ['new new.target()', ['new new.target()'], []],
      ['obj.new.new()', [], ['obj.new.new()']],
    ] as const) {
      const source = "function f() { const π = '𐐀'; return " + expression + '; }';
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.hasError, false, expression);
      for (const [kind, expected] of [
        ['new_expression', constructors],
        ['call_expression', calls],
      ] as const)
        assert.deepEqual(
          tree.rootNode
            .descendantsOfType(kind)
            .map((node) => [node.startIndex, node.endIndex, node.text]),
          expected.map((text) => [source.indexOf(text), source.indexOf(text) + text.length, text]),
          expression,
        );
    }
    const separate = 'obj.new\nnew new F()()';
    const parsed = parser.parse(separate);
    const recovered = typescriptProvider.recoverParseTree?.(parsed, separate) ?? parsed;
    assert.equal(recovered.rootNode.namedChildCount, 2);
    assert.equal(recovered.rootNode.descendantsOfType('call_expression').length, 0);
    assertTypeScriptRejections(parser, file, [
      ['new new F(', 1005, true],
      ['new new Foo?.()', 1209, false],
      ['new new F(..)()', 1135, true],
      ['new F!() + new new Missing(,)', 1135, false],
    ]);
  });

  test(
    'preserves statement boundaries around optional constructor results in ' + file,
    async () => {
      const parser = await createParserForLanguage(typescriptProvider.id, file);
      for (const prefix of [
        'previous()\n',
        'if (ready) previous()\r\n/* comment */ ',
        'outer: ',
        'if (ready) inner: ',
        'switch (key) { case 1: ',
      ]) {
        const source = prefix + 'new F()?.(1);' + (prefix.startsWith('switch') ? ' }' : '');
        const raw = parser.parse(source);
        const root = (typescriptProvider.recoverParseTree?.(raw, source) ?? raw).rootNode;
        assert.equal(root.hasError, false, source);
        const calls = root.descendantsOfType('call_expression');
        assert.deepEqual(
          calls.map((node) => node.text),
          prefix.includes('previous') ? ['previous()', 'new F()?.(1)'] : ['new F()?.(1)'],
          source,
        );
        const target = calls.at(-1)?.childForFieldName('function');
        assert.equal(target?.text, 'new F()');
        assert.equal(target?.startIndex, prefix.length);
        assert.equal(target?.endIndex, prefix.length + 7);
      }
      const separate = 'new F /*\n*/ !(x)';
      const tree = parser.parse(separate);
      const root = (typescriptProvider.recoverParseTree?.(tree, separate) ?? tree).rootNode;
      assert.equal(root.hasError, false);
      assert.equal(root.descendantsOfType('call_expression').length, 0);
      assert.equal(root.descendantsOfType('new_expression')[0].text, 'new F');
    },
  );

  test('keeps specialized tags distinct from comparisons in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    for (const text of [
      'fn<number>`value=${x}`',
      '(fn<number>)`value`',
      'kit.method<T, U>`value`',
      'fn<Promise<T>>`nested`',
      'fn<T[]> /* note */ `value`',
      'fn<T | U>`value`',
      'fn<A, T[k] & B>`v`',
      'fn<A.B[k]>`v`',
      'fn<A, { [k || v]: number }>`v`',
      'fn<A, { [(fn<A, T[k] && B>`v`)]: number }>`outer`',
      'fn<T /* && */ | U>`v`',
      'fn<typeof obj.field>`value`',
      'fn<typeof f<T[k] | B>>`ok`',
      'fn<typeof obj[K]>`ok`',
      'fn<<T>(x: T) => T>`value`',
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

test('preserves the callee across TSX expression boundaries', async () => {
  const parser = await createParserForLanguage(typescriptProvider.id, 'view.tsx');
  const source =
    'const view = <Panel a={p < make<A | B | C>(x)} b={fn<typeof read()>`v`} c={q + run<T>()} />;';
  const raw = parser.parse(source);
  const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
  assert.equal(tree.rootNode.hasError, false);
  assert.deepEqual(
    tree.rootNode.descendantsOfType('call_expression').map((n) => n.text),
    ['make<A | B | C>(x)', 'read()', 'run<T>()'],
  );
});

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
