/**
 * Coverage for the JavaScript scope-captures orchestrator, focused on the
 * #1876 array-method-callback narrowing.
 *
 * `const x = arr.map(a => …)` must NOT produce a `@declaration.function`
 * named `x` (the binding holds a value, not a callable) — only the
 * `@declaration.const`. Identifier-callee HOCs (`forwardRef`, `useMemo`)
 * and direct arrow assignments keep their `@declaration.function`.
 *
 * Runs against tree-sitter-javascript so it catches grammar drift before
 * the integration parity gate.
 */

import { describe, it, expect } from 'vitest';
import { emitJsScopeCaptures } from '../../../../src/core/ingestion/languages/javascript/captures.js';
import { emitTsScopeCaptures } from '../../../../src/core/ingestion/languages/typescript/captures.js';
import {
  collectCommonJsModuleKind,
  declarationScope,
} from '../../../../src/core/ingestion/languages/typescript/module-kind.js';

function matchesFor(src: string) {
  return emitJsScopeCaptures(src, 'test.js');
}

/** True when some match carries `tag` and its @declaration.name is `name`. */
function hasDecl(src: string, tag: string, name: string): boolean {
  return matchesFor(src).some((m) => m[tag] !== undefined && m['@declaration.name']?.text === name);
}

/** Count matches carrying `tag` (any name). */
function countTag(src: string, tag: string): number {
  return matchesFor(src).filter((m) => m[tag] !== undefined).length;
}

it('records immutable array aliases alongside their positional bindings', () => {
  const captures = matchesFor(`const [item, , [nested], fallback = x, ...rest] = source;
let [mutable] = source;
const [computed] = get();
const { field: named } = source;`);
  const channel = declarationScope(collectCommonJsModuleKind('test.js'));
  expect(channel?.valueAliases).toEqual({
    '1:7-1:11': '__ts_tuple_:0:source',
    '1:16-1:22': '__ts_tuple_:2,0:source',
    '4:8-4:20': 'source.field',
  });
  expect(
    captures
      .filter((match) => match['@type-binding.destructured'])
      .map((match) => match['@type-binding.name'].text),
  ).toEqual(['item', 'nested', 'fallback', 'rest', 'mutable', 'named']);
});

it.each(['typedef', 'callback'])(
  'keeps a class reference after quoted @%s text in a JSDoc type',
  (tag) => {
    const captures = matchesFor(
      [
        'class User {}',
        `/** @param {' @${tag} User '} label */`,
        'function labelText(label){}',
        '/** @param {User} value */',
        'function read(value){}',
      ].join('\n'),
    );
    const refs = captures
      .filter((m) => m['@reference.type_reference'])
      .map((m) => m['@reference.name'].text);
    expect(refs).toEqual(['User']);
  },
);

it('keeps real aliases after quoted JSDoc tags at their original offsets', () => {
  const declaration = '@typedef {Item} Row';
  const src = `/** @import {Item} from './model.js' @typedef {" @typedef Row "} Label ${declaration} */\nexport const value=0;`;
  const aliases = matchesFor(src).filter((m) => m['@declaration.type_alias']);
  expect(aliases.map((m) => m['@declaration.name'].text)).toEqual(['Row']);
  expect(aliases[0]['@declaration.name'].range.startCol).toBe(src.lastIndexOf('Row'));
});

it('keeps adjacent JSDoc declarations inside their own source spans', () => {
  const source =
    "/** @import {Item, Other} from './model.js' @typedef {Item} Row @typedef {Other} Pair */\nexport const value=0;";
  const declarations = matchesFor(source)
    .filter((match) => match['@declaration.type_alias'])
    .map((match) => [
      match['@declaration.name'].text,
      match['@declaration.type_alias'].range,
      match['@declaration.name'].range,
    ]);
  expect(declarations).toEqual([
    [
      'Row',
      { startLine: 1, startCol: 44, endLine: 1, endCol: 63 },
      { startLine: 1, startCol: 60, endLine: 1, endCol: 63 },
    ],
    [
      'Pair',
      { startLine: 1, startCol: 64, endLine: 1, endCol: 85 },
      { startLine: 1, startCol: 81, endLine: 1, endCol: 85 },
    ],
  ]);
});

it('does not put an empty callback inside the adjacent JSDoc declaration', () => {
  const captures = matchesFor(
    "/** @import {Item} from './model.js' @callback Make @typedef {Item} Row */\nexport const value=0;",
  );
  const aliases = captures
    .filter((match) => match['@declaration.type_alias'])
    .map((match) => [match['@declaration.name'].text, match['@declaration.type_alias'].range]);
  expect(aliases).toEqual([
    ['Make', { startLine: 1, startCol: 37, endLine: 1, endCol: 52 }],
    ['Row', { startLine: 1, startCol: 52, endLine: 1, endCol: 71 }],
  ]);
  expect(
    captures.some((match) => {
      const scope = match['@scope.function'];
      return scope?.text === 'Make' && scope.range.startCol >= 52;
    }),
  ).toBe(false);
});

it.each(['file.js', 'file.jsx'])('captures each exported lexical name once in %s', (file) => {
  const source = 'export const first = {}, second = 2;\nexport let third = 3;\nconst hidden = 4;';
  const declarations = emitJsScopeCaptures(source, file)
    .filter((match) => match['@declaration.const'])
    .map((match) => [
      match['@declaration.name'].text,
      match['@declaration.const'].range.startCol,
      match['@declaration.is-exported'].text,
    ]);
  expect(declarations).toEqual([
    ['first', 7, 'true'],
    ['second', 7, 'true'],
    ['third', 7, 'true'],
    ['hidden', 0, 'false'],
  ]);
});

describe('emitJsScopeCaptures — #1876 array-method-callback narrowing', () => {
  it('keeps callable-value bindings lexical across sibling functions', () => {
    const invokes = matchesFor(
      [
        'function target() {}',
        'function unrelated(target) { target(); }',
        'function entry() { target(); }',
      ].join('\n'),
    ).filter((match) => match['@callable-flow.invoke'] !== undefined);

    expect(invokes.map((match) => match['@callable-flow.invoke']!.range.startLine)).toEqual([2]);
  });

  it('does not emit @declaration.function for `const x = arr.map(a => …)`', () => {
    const src = 'const exportData = accountsList.map(account => ({ id: account.id }));';
    expect(hasDecl(src, '@declaration.const', 'exportData')).toBe(true);
    expect(hasDecl(src, '@declaration.function', 'exportData')).toBe(false);
    // Exactly one binding-bearing declaration for the name.
    expect(countTag(src, '@declaration.function')).toBe(0);
  });

  // Every method in ARRAY_CALLBACK_METHODS except `map` (covered above).
  it.each([
    'filter',
    'find',
    'findIndex',
    'findLast',
    'findLastIndex',
    'reduce',
    'reduceRight',
    'forEach',
    'some',
    'every',
    'flatMap',
    'sort',
  ])('suppresses the Function def for array method .%s()', (method) => {
    const src = `const x = arr.${method}((a) => a);`;
    expect(hasDecl(src, '@declaration.function', 'x')).toBe(false);
    expect(hasDecl(src, '@declaration.const', 'x')).toBe(true);
  });

  it('keeps @declaration.function for an identifier-callee HOC (forwardRef)', () => {
    const src = 'const Button = forwardRef((props, ref) => null);';
    expect(hasDecl(src, '@declaration.function', 'Button')).toBe(true);
  });

  it('keeps @declaration.function for useMemo (identifier callee, unchanged this round)', () => {
    const src = 'const value = useMemo(() => compute(), []);';
    expect(hasDecl(src, '@declaration.function', 'value')).toBe(true);
  });

  it('keeps dual classification for a direct arrow `const fn = () => {}`', () => {
    const src = 'const fn = () => { doThing(); };';
    expect(hasDecl(src, '@declaration.function', 'fn')).toBe(true);
    expect(hasDecl(src, '@declaration.const', 'fn')).toBe(true);
  });

  it('keeps @declaration.function for a non-array fluent-API member call (accepted limitation)', () => {
    const src = 'const q = qb.where((row) => row.ok);';
    expect(hasDecl(src, '@declaration.function', 'q')).toBe(true);
  });

  it('suppresses an in-set method name on a NON-array receiver (accepted receiver-blind limitation)', () => {
    // The predicate keys on the method NAME only, never the receiver type —
    // tree-sitter has no type info. So `.map` on an RxJS observable (or
    // Map/Set `.forEach`, a query builder `.sort`, a lodash chain `.filter`)
    // is also treated as a callback and loses its Function def. Accepted: the
    // binding holds the call's result value, so a value def is correct anyway.
    const src = 'const stream = source$.map((event) => handle(event));';
    expect(hasDecl(src, '@declaration.function', 'stream')).toBe(false);
    expect(hasDecl(src, '@declaration.const', 'stream')).toBe(true);
  });

  it('suppresses the outer .map() callback in a chained array call', () => {
    const src = 'const x = arr.filter((a) => a).map((b) => b);';
    expect(hasDecl(src, '@declaration.function', 'x')).toBe(false);
    expect(hasDecl(src, '@declaration.const', 'x')).toBe(true);
  });

  it('suppresses through an export_statement wrapper', () => {
    const src = 'export const x = arr.map((a) => a);';
    expect(hasDecl(src, '@declaration.function', 'x')).toBe(false);
    expect(hasDecl(src, '@declaration.const', 'x')).toBe(true);
  });

  it('suppresses a function_expression callback', () => {
    const src = 'const x = arr.map(function (a) { return a; });';
    expect(hasDecl(src, '@declaration.function', 'x')).toBe(false);
    expect(hasDecl(src, '@declaration.const', 'x')).toBe(true);
  });

  it('suppresses an optional-chained array call `arr?.map(...)`', () => {
    const src = 'const x = arr?.map((a) => a);';
    expect(hasDecl(src, '@declaration.function', 'x')).toBe(false);
  });

  it('suppresses a parenthesized callee `(arr.map)(cb)`', () => {
    const src = 'const x = (arr.map)((a) => a);';
    expect(hasDecl(src, '@declaration.function', 'x')).toBe(false);
  });

  it('suppresses a computed callee `arr["map"](cb)`', () => {
    const src = 'const x = arr["map"]((a) => a);';
    expect(hasDecl(src, '@declaration.function', 'x')).toBe(false);
  });

  it('suppresses export-default array-method wrappers', () => {
    const src = 'export default arr.map((a) => a);';
    expect(countTag(src, '@declaration.function')).toBe(0);
  });

  it('suppresses obvious built-in callback wrappers in export default', () => {
    const src = 'export default setTimeout(() => work());';
    expect(countTag(src, '@declaration.function')).toBe(0);
  });

  it('rewrites export-default HOC names to the file stem', () => {
    const matches = emitJsScopeCaptures(
      'export default React.memo((props) => props);',
      'routes/health-check.jsx',
    );
    expect(
      matches.some(
        (m) =>
          m['@declaration.function'] !== undefined &&
          m['@declaration.name']?.text === 'health-check',
      ),
    ).toBe(true);
  });

  it('names create: publicProcedure.mutation(withAuth(async () => {}))', () => {
    const src = 'const r = { create: publicProcedure.mutation(withAuth(async () => {})) };';
    expect(hasDecl(src, '@declaration.function', 'create')).toBe(true);
  });

  it('does not name variable-level nested HOC memo(forwardRef(...)) as Function', () => {
    const src = 'const Wrapped = memo(forwardRef(() => null));';
    expect(hasDecl(src, '@declaration.function', 'Wrapped')).toBe(false);
    expect(hasDecl(src, '@declaration.const', 'Wrapped')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// JSX-element-as-call-argument arity (#1956 tri-review U3): a JSX component used
// as a call argument, e.g. `render(<Foo a={1} b={2} />)`, must NOT inherit the
// enclosing call's arity. The JSX element is itself a `@reference.call.*` anchor;
// the call-arity walk-up would ascend from it into the enclosing call_expression
// and mis-attribute that call's arity. An early guard skips arity synthesis when
// the call anchor is a JSX element (restoring the pre-#1951 range-based behavior).
// ---------------------------------------------------------------------------

/** Arity text for the call-site match whose callee `@reference.name` is `name`;
 *  `'NONE'` when no such call-site match exists, `undefined` when it exists with
 *  no `@reference.arity`. */
function callArity(src: string, name: string, file = 'test.jsx'): string | undefined | 'NONE' {
  const matches = emitJsScopeCaptures(src, file).filter(
    (m) =>
      Object.keys(m).some((k) => k.startsWith('@reference.call')) &&
      m['@reference.name']?.text === name,
  );
  if (matches.length === 0) return 'NONE';
  return matches[0]['@reference.arity']?.text;
}

describe('emitJsScopeCaptures — JSX-as-call-arg arity (#1956 U3)', () => {
  it('does not attribute the enclosing call arity to a JSX component reference', () => {
    const src = 'render(<Foo a={1} b={2} />);';
    // The Foo JSX component ref must carry NO arity (was wrongly 1 before the fix).
    expect(callArity(src, 'Foo')).toBeUndefined();
    // The enclosing render() call keeps its real arity (1 argument: the element).
    expect(callArity(src, 'render')).toBe('1');
  });

  it('keeps arity on a plain (non-JSX) call (regression guard)', () => {
    expect(callArity('foo(1, 2);', 'foo', 'test.js')).toBe('2');
  });

  it('emits no arity for a standalone JSX element not used as a call argument', () => {
    expect(callArity('const x = <Foo />;', 'Foo')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// JSDoc @extends / @augments / @implements (#1646)
// ---------------------------------------------------------------------------

function jsDocInherits(src: string) {
  return matchesFor(src)
    .filter((m) => m['@reference.inherits'] !== undefined)
    .map((m) => ({
      name: m['@reference.name']?.text,
      qualifiedName: m['@reference.qualified-name']?.text,
      kind: m['@reference.heritage-kind']?.text,
      typeArguments: m['@reference.type-arguments']?.text,
    }));
}

describe('emitJsScopeCaptures — JSDoc @extends / @implements (#1646)', () => {
  it('emits IMPLEMENTS but not EXTENDS when a class has no extends clause', () => {
    const src = [
      'class Base {}',
      'class IFoo {}',
      '/** @extends {Base} @implements {IFoo} */',
      'class Child {}',
    ].join('\n');

    expect(jsDocInherits(src)).toEqual([
      { name: 'IFoo', qualifiedName: undefined, kind: 'IMPLEMENTS', typeArguments: '' },
    ]);
  });

  it('supports unbraced @implements and multiple @implements tags while ignoring standalone @augments', () => {
    const src = [
      '/**',
      ' * @augments Base description text',
      ' * @implements IFoo',
      ' * @implements {IBar}',
      ' */',
      'class Child {}',
    ].join('\n');

    expect(jsDocInherits(src)).toEqual([
      { name: 'IFoo', qualifiedName: undefined, kind: 'IMPLEMENTS', typeArguments: '' },
      { name: 'IBar', qualifiedName: undefined, kind: 'IMPLEMENTS', typeArguments: '' },
    ]);
  });

  it('preserves qualified names and generic type arguments on @implements and matching extends', () => {
    const src = [
      '/**',
      ' * @extends {ns.Base<User>}',
      ' * @implements {api.IRepo<Item, string>}',
      ' */',
      'export class Child {}',
    ].join('\n');

    expect(jsDocInherits(src)).toEqual([
      {
        name: 'api.IRepo',
        qualifiedName: 'api.IRepo',
        kind: 'IMPLEMENTS',
        typeArguments: '<Item, string>',
      },
    ]);

    const matchedExtends = [
      '/**',
      ' * @extends {Base<User>}',
      ' * @implements {IFoo}',
      ' */',
      'export class TypedChild extends Base {}',
      '/** @augments ns.Base<Map<string, number>> */',
      'export class QualifiedTypedChild extends ns.Base {}',
    ].join('\n');

    expect(jsDocInherits(matchedExtends)).toEqual([
      {
        name: 'ns.Base',
        qualifiedName: 'ns.Base',
        kind: undefined,
        typeArguments: '<Map<string, number>>',
      },
      { name: 'Base', qualifiedName: undefined, kind: undefined, typeArguments: '<User>' },
      { name: 'IFoo', qualifiedName: undefined, kind: 'IMPLEMENTS', typeArguments: '' },
    ]);
  });

  it('keeps only the extends clause base when JSDoc @extends disagrees (TS8023)', () => {
    const src = ['class A {}', 'class B {}', '/** @extends {B} */', 'class C extends A {}'].join(
      '\n',
    );

    expect(jsDocInherits(src)).toEqual([
      { name: 'A', qualifiedName: undefined, kind: undefined, typeArguments: undefined },
    ]);
  });

  it('handles export default class and deduplicates repeated @implements', () => {
    const src = [
      '/** @extends {Base} @implements {IFoo} @implements {IFoo} */',
      'export default class extends Base {}',
    ].join('\n');

    expect(jsDocInherits(src)).toEqual([
      { name: 'Base', qualifiedName: undefined, kind: undefined, typeArguments: undefined },
      { name: 'IFoo', qualifiedName: undefined, kind: 'IMPLEMENTS', typeArguments: '' },
    ]);

    const jsDocOnly = ['/** @extends {Base} @implements {IFoo} */', 'export default class {}'].join(
      '\n',
    );

    expect(jsDocInherits(jsDocOnly)).toEqual([
      { name: 'IFoo', qualifiedName: undefined, kind: 'IMPLEMENTS', typeArguments: '' },
    ]);
  });

  it('ignores unions, inline imports, structural types, unbalanced generics, overlong payloads, and line comments', () => {
    const tooLong = 'A'.repeat(205);
    const src = [
      '/** @extends {A | B} @implements A | B @implements {{ save: Function }} */',
      'class UnionAndRecord {}',
      `/** @implements {import('./base').IFoo} @implements {${tooLong}} @implements Base<Unclosed */`,
      'class InlineImportLongAndUnbalanced {}',
      `/** @implements {Base<!!>} @implements !Bad @implements ${tooLong} */`,
      'class InvalidGenericAndUnbraced {}',
      '/** @implements Base<T>> @implements Base> @implements Base<T><U> */',
      'class UnbalancedUnbracedGenerics {}',
      '/** @implements {Base<T>>} @implements {Base<>} */',
      'class UnbalancedBracedGenerics {}',
      'class HocChild extends withFoo(Bar) {}',
      '/** @implements Base<Map<string, number>> description */',
      'class ValidNestedUnbraced {}',
      '// @implements {IFoo}',
      'class LineCommentOnly {}',
    ].join('\n');

    expect(jsDocInherits(src)).toEqual([
      {
        name: 'Base',
        qualifiedName: undefined,
        kind: 'IMPLEMENTS',
        typeArguments: '<Map<string, number>>',
      },
    ]);
    expect(jsDocInherits('class PlainChild extends Base {}')).toEqual([
      {
        name: 'Base',
        qualifiedName: undefined,
        kind: undefined,
        typeArguments: undefined,
      },
    ]);
  });

  it('preserves JSDoc parameter, return, variable, and field bindings via findPrecedingJsDoc', () => {
    const src = [
      '/** @param {User} u @returns {Repo} */',
      'function load(u) { return u; }',
      'class Store {',
      '  /** @type {Repo} */',
      '  repo;',
      '  /** @returns {Repo} */',
      '  get() { return this.repo; }',
      '}',
      '/** @type {Repo} @returns {Repo} */',
      'const makeRepo = () => new Repo();',
    ].join('\n');

    const matches = matchesFor(src);
    const bindings = matches.filter((m) => m['@type-binding.name'] !== undefined);
    expect(
      bindings.some(
        (m) =>
          m['@type-binding.name']?.text === 'u' &&
          m['@type-binding.type']?.text === 'User' &&
          m['@type-binding.parameter'] !== undefined,
      ),
    ).toBe(true);
    expect(
      bindings.some(
        (m) =>
          m['@type-binding.name']?.text === 'load' &&
          m['@type-binding.type']?.text === 'Repo' &&
          m['@type-binding.return'] !== undefined,
      ),
    ).toBe(true);
    expect(
      bindings.some(
        (m) =>
          m['@type-binding.name']?.text === 'get' &&
          m['@type-binding.type']?.text === 'Repo' &&
          m['@type-binding.return'] !== undefined,
      ),
    ).toBe(true);
    expect(
      bindings.some(
        (m) =>
          m['@type-binding.name']?.text === 'makeRepo' &&
          m['@type-binding.type']?.text === 'Repo' &&
          m['@type-binding.annotation'] !== undefined,
      ),
    ).toBe(true);
    expect(
      bindings.some(
        (m) =>
          m['@type-binding.name']?.text === 'repo' &&
          m['@type-binding.type']?.text === 'Repo' &&
          m['@type-binding.class-field'] !== undefined,
      ),
    ).toBe(true);
  });
});

it('captures only local names in direct, defaulted and mixed parameter patterns', () => {
  const matches =
    matchesFor(String.raw`function direct([first, , [inner = fallback()], ...tail], [last] = []) {}
function mixed([{key: target}, ...[extra]], {rows: [nested]}) {}
function rest(...[{entry: callback}]) {}
function escaped([\u0069tem]) {}
function plain(value) {}`);
  const names = matches.flatMap((match) => {
    const capture = match['@scope.lexical-names'];
    return capture ? [[capture.range.startLine, JSON.parse(capture.text)]] : [];
  });
  expect(names).toEqual([
    [1, ['first', 'inner', 'tail', 'last']],
    [2, ['target', 'extra', 'nested']],
    [3, ['callback']],
    [4, ['item']],
  ]);
});

it.each([
  'class User {}',
  "import * as api from './api.js'; import { User } from './impl.js';",
  "/** @import * as api from './api.js' */\nconst { User } = require('./impl');",
  "const api = require('./api'); const { User } = require('./impl');",
])('preserves a qualified JSDoc return beside a constructor namesake in %s', (declarations) => {
  const matches = matchesFor(`${declarations}
/** @returns {Promise<api.User>} */
async function read() { return new User(); }`);
  const result = matches.find((match) => match['@type-binding.return']);
  expect(result?.['@type-binding.type']?.text).toBe('Promise<api.User>');
});

it('keeps a CommonJS construction separate from the written qualification', () => {
  const matches = matchesFor(`const { User } = require('./impl');
/** @returns {Promise<api.User>} */
async function direct() { return new User(); }
/** @returns {Promise<api.User>} */
async function shadowed(User) { return new User(); }
/** @returns {Promise<api.User>} */
async function mixed(flag) { if (flag) return new User(); return other(); }`);
  const results = matches.filter((match) => match['@type-binding.return']);
  expect(results.map((match) => match['@type-binding.type']?.text)).toEqual([
    'Promise<api.User>',
    'Promise<api.User>',
    'Promise<api.User>',
  ]);
  expect(results.map((match) => match['@jsdoc.constructed-result']?.text)).toEqual([
    'Promise<User>',
    undefined,
    undefined,
  ]);
});

it('captures local spread and literal arguments independently of import text', () => {
  const source = [
    'function local(a, b) {}',
    "function invoke(...args) { local(...args, 'tag'); }",
    'function empty() { local(); }',
  ].join('\n');
  const facts = (text: string) => {
    matchesFor(text);
    return declarationScope(collectCommonJsModuleKind('test.js'))?.callArguments;
  };
  const script = facts(source);
  expect(Object.values(script ?? {})).toEqual([[{ spread: 'args' }, "'tag'"]]);
  expect(facts(source + '\n/* unrelated import */')).toEqual(script);
});

it.each(['js', 'ts'])('keeps leading reference paths in compiler order for .%s', (ext) => {
  const file = 'test.' + ext;
  const emit = ext === 'js' ? emitJsScopeCaptures : emitTsScopeCaptures;
  const matches = emit(
    [
      '#!/usr/bin/env node',
      '// leading comment',
      "/// <reference path='./first.ts' />",
      '/// <Reference preserve="true" PATH="./second" />',
      '/// <reference path="./old.ts" path="./first.ts" preserve="true" />',
      '/// <reference types="node" path="./types.ts" />',
      '/// <reference path="./lib.ts" lib="dom" />',
      '/// <reference path="./default.ts" no-default-lib="true" />',
      '/// <reference\u00a0path="./non-directive.ts" />',
      '/// <reference data-path="./data.ts" />',
      '/// <reference other=\'path="./quoted.ts"\' />',
      '//// <reference path="./extra-slash.ts" />',
      '/* /// <reference path="./block.ts" /> */',
      'export const marker = 1;',
      '/// <reference path="./late.ts" />',
    ].join('\n'),
    file,
  );
  expect(declarationScope(collectCommonJsModuleKind(file))?.referencePaths).toEqual([
    './first.ts',
    './second',
    './first.ts',
  ]);
  expect(matches.filter((match) => match['@import.statement'])).toEqual([]);
});

it.each([
  { statement: 'var local = 1;', commonJs: false, script: true },
  { statement: 'module.exports = 1;', commonJs: true, script: false },
  { statement: 'export const global = 1;', commonJs: false, script: false },
])(
  'retains JavaScript module classification with a reference before $statement',
  ({ statement, commonJs, script }) => {
    const matches = matchesFor('/// <reference path="./model.ts" />\n' + statement);
    const channel = declarationScope(collectCommonJsModuleKind('test.js'));
    expect(channel).toMatchObject({
      referencePaths: ['./model.ts'],
      commonJs,
      script: false,
      globalNames: [],
    });
    expect(channel?.scriptUnlessConfigured).toBe(script || undefined);
    expect(channel?.scriptNames).toBeUndefined();
    expect(matches.filter((match) => match['@import.statement'])).toEqual([]);
  },
);

it('keeps compiler visits to shadowed require calls and inline JSDoc types out of runtime imports', () => {
  const matches = matchesFor(
    [
      "/** @typedef {import('./a').A} A */",
      'function read(require) {',
      "  return require(/* leading */ './b');",
      '}',
      "/** @type {import('./c').C} */",
      'let value;',
      "/** @returns {import('./d').D} */",
      'function load(require) {',
      '  return require?.(`./e`);',
      '}',
    ].join('\n'),
  );
  const channel = declarationScope(collectCommonJsModuleKind('test.js'));
  expect(channel?.programImports).toEqual([
    { specifier: './a', at: { startLine: 1, startCol: 14 } },
    { specifier: './b', at: { startLine: 3, startCol: 9 }, loader: 'require' },
    { specifier: './c', at: { startLine: 5, startCol: 11 } },
    { specifier: './d', at: { startLine: 7, startCol: 14 } },
    { specifier: './e', at: { startLine: 9, startCol: 9 }, loader: 'require' },
  ]);
  expect(matches.filter((match) => match['@import.statement'])).toEqual([]);
});

it('preserves the existing runtime binding for a nested direct require', () => {
  const matches = matchesFor("function read() {\n  require('./f');\n}");
  const channel = declarationScope(collectCommonJsModuleKind('test.js'));
  expect(channel?.programImports).toEqual([
    { specifier: './f', at: { startLine: 2, startCol: 2 }, loader: 'require' },
  ]);
  expect(matches.flatMap((match) => match['@import.source']?.text ?? [])).toEqual(['./f']);
});

it('retains source positions for bare types and properties of JSDoc object typedefs', () => {
  const matches = matchesFor(
    [
      '/**',
      " * @typedef {Object} T @property {import('./b').B} item",
      ' */',
      "/** @type import('./c').C */",
      'let c;',
      "/** @exception {import('./d').D} */",
      'function check() {}',
      "/** @type {typeof import('./g')} */",
      'let moduleType;',
      "let value; /** @type {import('./a').A} */ (value);",
    ].join('\n'),
  );
  expect(declarationScope(collectCommonJsModuleKind('test.js'))?.programImports).toEqual([
    { specifier: './b', at: { startLine: 2, startCol: 34 } },
    { specifier: './c', at: { startLine: 4, startCol: 10 } },
    { specifier: './d', at: { startLine: 6, startCol: 16 } },
    { specifier: './g', at: { startLine: 8, startCol: 18 } },
    { specifier: './a', at: { startLine: 10, startCol: 22 } },
  ]);
  expect(matches.filter((match) => match['@import.statement'])).toEqual([]);
});

it('visits nested JSDoc import types in source order without importing values', () => {
  const first = "/** @type { Array<import('./item').Item> | typeof import('./other') } */";
  const second =
    "/** @param {{ item: import('./model').Item, key: \"import('./quoted')\" }} data */";
  const third = "/** @returns {Promise<import('./result').Done>} */";
  const matches = matchesFor(
    [
      first,
      'let value;',
      second,
      'function inspect(data) {}',
      third,
      'function run() {}',
      "/** @type {`import('./literal')`} */",
      'let tag;',
      '/** @type { { import(key: string): void } } */',
      'let method;',
      "/** @type {number} A reference to import('./description') */",
      'let n;',
      "/** @type number description import('./bare') */",
      'let m;',
    ].join('\n'),
  );
  expect(declarationScope(collectCommonJsModuleKind('test.js'))?.programImports).toEqual([
    { specifier: './item', at: { startLine: 1, startCol: first.indexOf('import') } },
    { specifier: './other', at: { startLine: 1, startCol: first.lastIndexOf('import') } },
    { specifier: './model', at: { startLine: 3, startCol: second.indexOf('import') } },
    { specifier: './result', at: { startLine: 5, startCol: third.indexOf('import') } },
  ]);
  expect(matches.filter((match) => match['@import.statement'])).toEqual([]);
});

it('keeps nested imports in bare, rest and explicitly resolved JSDoc types', () => {
  const inputs = [
    ["@type Array.<import('./a').A>", 'a'],
    ["@type (import('./b').B | null)", 'b'],
    ["@type [string, import('./c').C]", 'c'],
    ["@type string | import('./d').D", 'd'],
    ["@type keyof import('./e').E", 'e'],
    ["@type (() => import('./f').F)", 'f'],
    ["@param {...import('./g').G} x", 'g'],
    ["@type {Array<import('./h',{ with: { 'resolution-mode': 'require' } }).H>}", 'h', 'require'],
    ["@type {import('./i',{ with: { 'resolution-mode': 'import' } }).I}", 'i', 'import'],
    ["@type {`x${keyof import('./j').J}`}", 'j'],
    ["@type {import('./k').K}} description", 'k'],
  ] as const;
  for (const [tag, name, loader] of inputs) {
    const doc = '/** ' + tag + ' */';
    matchesFor(doc + '\n' + (tag.startsWith('@param') ? 'function read(...x) {}' : 'let v;'));
    expect(declarationScope(collectCommonJsModuleKind('test.js'))?.programImports, tag).toEqual([
      {
        specifier: './' + name,
        at: { startLine: 1, startCol: doc.indexOf('import') },
        ...(loader && { loader }),
      },
    ]);
  }
});

it('checks the enclosing JSDoc type before visiting an inline import', () => {
  const valid = [
    "/** @type {Array<\n * import(\n * './a'\n * ).A>} */",
    "/** @type {import('./a',{with:{type:'json'}}).A} */",
    "/** @type {import('./a',{with:{type:'json','resolution-mode':'import'}}).A} */",
    "/** @type import('./a').A|import('./b').B */",
    "/** @type import('./a').A[] | import('./b').B */",
    "/** @type Array<()=>import('./a').A> */",
  ];
  for (const doc of valid) {
    matchesFor(doc + '\nlet value;');
    const visits = declarationScope(collectCommonJsModuleKind('test.js'))?.programImports;
    expect(
      visits?.map((v) => v.specifier),
      doc,
    ).toEqual(doc.includes('./b') ? ['./a', './b'] : ['./a']);
    if (doc.includes('resolution-mode')) expect(visits?.[0].loader).toBe('import');
  }
  for (const type of [
    'function(...T):void',
    'function(T):void',
    '(...T)',
    '(function(...T))',
    'Array<...T>',
    "function('T'):T",
    'a b T',
    'm. T',
    'function(t:T):void',
    'Array<function(...T):void>',
  ]) {
    const value = type.replaceAll('T', "import('./a').A");
    matchesFor('/** @type {' + value + '} */\nlet item;');
    expect(
      declarationScope(collectCommonJsModuleKind('test.js'))?.programImports,
      value,
    ).toBeUndefined();
  }
});

it('records parameter and result imports of a final standalone callback in source order', () => {
  const matches = matchesFor(
    [
      '/** @callback Handler',
      " * @param {import('./user.js').User} user",
      " * @returns {Promise<import('./result.js').Result>}",
      ' */',
    ].join('\n'),
  );
  expect(declarationScope(collectCommonJsModuleKind('test.js'))?.programImports).toEqual([
    { specifier: './user.js', at: { startLine: 2, startCol: 11 } },
    { specifier: './result.js', at: { startLine: 3, startCol: 21 } },
  ]);
  expect(matches.filter((match) => match['@import.statement'])).toEqual([]);
});

it('visits a standalone callback only at a leading top-level comment', () => {
  const doc = "/**@callback Handler @param {import('./model').Item} item */";
  for (const prefix of ['let value; ', 'function skip() {\n']) {
    matchesFor(prefix + doc + (prefix.endsWith('\n') ? '\n}' : ''));
    expect(declarationScope(collectCommonJsModuleKind('test.js'))?.programImports).toBeUndefined();
  }
  matchesFor('let value;\n' + doc + '\n// end');
  expect(declarationScope(collectCommonJsModuleKind('test.js'))?.programImports).toEqual([
    { specifier: './model', at: { startLine: 2, startCol: doc.indexOf('import') } },
  ]);
});

it.each(['callback', 'typedef'])('ignores a quoted @%s inside an unattached type', (tag) => {
  matchesFor(`/** @type {' @${tag} Fake ' | import('./unused').Item} */`);
  expect(declarationScope(collectCommonJsModuleKind('test.js'))?.programImports).toBeUndefined();
});

it('anchors repeated import types on each attached comment', () => {
  const doc = "/** @type {Array<import('./a').A>} */";
  matchesFor([doc, 'let a; ' + doc, 'let b;', '  ' + doc, 'let c;'].join('\n'));
  const column = doc.indexOf('import');
  expect(declarationScope(collectCommonJsModuleKind('test.js'))?.programImports).toEqual([
    { specifier: './a', at: { startLine: 1, startCol: column } },
    { specifier: './a', at: { startLine: 4, startCol: column + 2 } },
  ]);
});

it('excludes indirect or nonliteral requires and comment examples from compiler visits', () => {
  matchesFor(
    [
      "/* @typedef {import('./a').A} A */",
      "/** @example import('./b').B */",
      "/** `@type {import('./c').C}` */",
      '/** @type {\' @type {import("./quoted").B} \'} */',
      "/** @typedef {string} Text @property {import('./wrong').B} item */",
      "let previous; /** @typedef {import('./trailing').A} A */",
      "let line; /** note */ /** @type {import('./later').A} */",
      "function skip(/** @type {import('./empty').B} */) {}",
      "skip(\n/** @type {import('./argument').B} */ x);",
      'function read(require, obj, path) {',
      "  new require('./ctor'); (require)('./wrapped'); obj.require('./member');",
      "  require(('./argument')); require('./one', './two'); require('./' + path);",
      "  req\\u0075ire('./escaped'); require(path); require(`./${path}`); require`./tag`;",
      "  /** @typedef {import('./orphan').B} B */",
      '}',
      "/** @type {import('./end').B} */",
    ].join('\n'),
  );
  expect(declarationScope(collectCommonJsModuleKind('test.js'))?.programImports).toBeUndefined();
});

it('requires a statement boundary after await or export before attaching a type import', () => {
  matchesFor("function plain(await) { return await\n/** @type {import('./yes').Y} */ x; }");
  expect(declarationScope(collectCommonJsModuleKind('test.js'))?.programImports).toEqual([
    { specifier: './yes', at: { startLine: 2, startCol: 11 } },
  ]);
  matchesFor(
    [
      'export {};',
      'async function load() { return await',
      "/** @type {import('./async').A} */ x; }",
      'export',
      "/** @type {import('./export').B} */ const value = 1;",
      'await',
      "/** @type {import('./module').C} */ y;",
    ].join('\n'),
  );
  expect(declarationScope(collectCommonJsModuleKind('test.js'))?.programImports).toBeUndefined();
});

it('anchors named JSDoc field types in the comment without adding function owners', () => {
  const matches = matchesFor(
    [
      'class Store {',
      '  /** @type {User} */',
      '  user;',
      '  /** @type {number} */',
      '  count;',
      '  /** @returns {Wrong} */',
      '  data;',
      '}',
    ].join('\n'),
  );
  const refs = matches.filter((m) => m['@reference.type_reference']);
  expect(refs.map((m) => m['@reference.name'])).toEqual([
    {
      name: '@reference.name',
      text: 'User',
      range: { startLine: 2, startCol: 13, endLine: 2, endCol: 17 },
    },
  ]);
  expect(refs[0]['@reference.lookup-purpose']?.text).toBe('type');
  expect(refs[0]['@reference.caller-scope']).toBeUndefined();
});

it('keeps nested names in the lexical scope of their annotation', () => {
  const matches = matchesFor(
    [
      '/** @returns {Promise<Array<Üser[]>>} */',
      'async function list() { return []; }',
      '/**',
      ' * @param {Map<',
      ' *   Local,',
      ' *   Array<Local>',
      ' * >} values',
      ' */',
      'function lookup(values) {}',
      '/** @template User',
      ' * @param {Array<User>} items',
      ' * @returns {Promise<ReadonlyArray<User>>}',
      ' */',
      'async function shadow(items) { return items; }',
      '/** @param {Array<"User">} values */',
      'function literal(values) {}',
      '/** @param {Array<{User:string}>} values */',
      'function record(values) {}',
      '/** @param {Map<namespace.Other, namespace.User>} values */',
      'function qualified(values) {}',
      '/** @param {Map<User,,Other>} values */',
      'function invalid(values) {}',
      '/** @param {Map<User,Array<Other>} values */',
      'function missing(values) {}',
    ].join('\n'),
  );
  const refs = matches.filter(
    (m) =>
      m['@reference.type_reference'] &&
      ['Üser', 'Local', 'User', 'Other'].includes(m['@reference.name']?.text ?? ''),
  );
  expect(refs.map((m) => m['@reference.name'])).toEqual([
    {
      name: '@reference.name',
      text: 'Üser',
      range: { startLine: 1, startCol: 28, endLine: 1, endCol: 32 },
    },
    {
      name: '@reference.name',
      text: 'Local',
      range: { startLine: 5, startCol: 5, endLine: 5, endCol: 10 },
    },
    {
      name: '@reference.name',
      text: 'Local',
      range: { startLine: 6, startCol: 11, endLine: 6, endCol: 16 },
    },
    {
      name: '@reference.name',
      text: 'User',
      range: { startLine: 11, startCol: 17, endLine: 11, endCol: 21 },
    },
    {
      name: '@reference.name',
      text: 'User',
      range: { startLine: 12, startCol: 35, endLine: 12, endCol: 39 },
    },
  ]);
  expect(refs[0]['@reference.caller-scope']?.text).toContain('Function');
  const shadow = matches.find((m) => m['@declaration.name']?.text === 'shadow');
  expect(shadow?.['@declaration.type-parameters']?.text).toBe('<User>');
  for (const ref of refs.slice(3)) {
    const owner = 'scope:test.js#14:0-14:46:Function';
    expect(ref['@reference.caller-scope']?.text).toBe(owner);
    expect(ref['@reference.lookup-scope']?.text).toBe(owner);
  }
});

it('retains nested names and rejects incomplete generic applications', () => {
  const depth = 39;
  const type = 'Array<'.repeat(depth) + 'User[]' + '>'.repeat(depth) + '[]';
  const comment = '/** @type {' + type + '} */';
  const matches = matchesFor(
    [
      comment,
      'let nested;',
      '/** @type {Array<User><Item>} */',
      'let twice;',
      '/** @type {Array<,User>} */',
      'let before;',
      '/** @type {User[]<Item>} */',
      'let applied;',
      '/** @type {User,Item} */',
      'let loose;',
      '/** @type {Array<User>>} */',
      'let extra;',
    ].join('\n'),
  );
  const references = matches
    .filter((m) => m['@reference.type_reference'])
    .map((m) => m['@reference.name']);
  const start = comment.indexOf('User');
  expect(references).toHaveLength(depth + 1);
  expect(references.at(-1)).toEqual({
    name: '@reference.name',
    text: 'User',
    range: { startLine: 1, startCol: start, endLine: 1, endCol: start + 4 },
  });
});

it('binds only the local names from a multiline JSDoc import and retains each reference', () => {
  const matches = matchesFor(
    [
      '/**',
      ' * @import {',
      ' *   User as Local,',
      ' *   Item',
      " * } from './models.js'",
      ' */',
      '/** @type {Item} */',
      'let item;',
      '/** @type {Local} */',
      'let local;',
      '/** @type {User} */',
      'let user;',
    ].join('\n'),
  );
  const refs = matches.filter((m) => m['@reference.type_reference']);
  expect(
    refs.map((m) => {
      const { text, range } = m['@reference.name'];
      return [text, range.startLine, range.startCol, range.endCol];
    }),
  ).toEqual([
    ['Item', 7, 11, 15],
    ['Local', 9, 11, 16],
    ['User', 11, 11, 15],
  ]);
  const imports = matches.filter((m) => m['@import.statement']);
  expect(
    imports.map((m) => [
      m['@import.name'].text,
      m['@import.alias']?.text,
      m['@import.source'].text,
      m['@import.type-only'] !== undefined,
    ]),
  ).toEqual([
    ['User', 'Local', './models.js', true],
    ['Item', undefined, './models.js', true],
  ]);
});

it('leaves only erased JSDoc receivers and their copies without a property owner', () => {
  const members = matchesFor(`/** @import * as api from './api.js' */
import { tags } from './values.js';
function erased() { return api.tag(); }
function parameter(api) { return api.tag(); }
function local() { const api = tags; return (api).tag(); }
function alias() { const copy = api; return copy.tag(); }
function hoisted() { if (true) { var api = tags; } return api.tag(); }`).filter(
    (match) => match['@reference.call.member'],
  );
  expect(
    members.map(
      (match) => (match['@reference.property-owner'] ?? match['@reference.receiver']).text,
    ),
  ).toEqual(['', 'api', 'api', '', 'api']);
});
