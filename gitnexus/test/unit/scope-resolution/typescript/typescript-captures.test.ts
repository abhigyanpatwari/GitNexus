/**
 * Unit 1 coverage for the TypeScript scope query + captures orchestrator.
 *
 * Pins the capture-tag vocabulary + range shape for every construct the
 * scope-resolution pipeline reads. Runs against tree-sitter-typescript so it
 * catches grammar drift (node renames, field-name changes) before the
 * integration parity gate does.
 *
 * Import-decomposition assertions (per-specifier markers, `type`-only
 * flagging, dynamic-import normalization) live in
 * `typescript-imports.test.ts` alongside Unit 2.
 * Receiver-binding and arity-metadata assertions live in
 * `typescript-hooks.test.ts` alongside Units 3–5.
 */

import { describe, it, expect, vi } from 'vitest';
import { parseSourceSafe } from '../../../../src/core/tree-sitter/safe-parse.js';
import { getTsParser } from '../../../../src/core/ingestion/languages/typescript/query.js';
import { propertyToken } from '../../../../src/core/ingestion/languages/typescript/index-signatures.js';
import { synthesizeTsLocalImports } from '../../../../src/core/ingestion/languages/typescript/local-loaders.js';
import { isRegistrationHandle } from '../../../../src/core/ingestion/ts-js-hoc-utils.js';
import { decodeReceiverChain } from '../../../../src/core/ingestion/utils/receiver-chain-codec.js';
import {
  dropRebindingFacts,
  emitTsScopeCaptures,
} from '../../../../src/core/ingestion/languages/typescript/captures.js';
import { sourceRangeKey } from '../../../../src/core/ingestion/utils/ast-helpers.js';

function tagsFor(src: string): string[][] {
  const matches = emitTsScopeCaptures(src, 'test.ts');
  return matches.map((m) => Object.keys(m).sort());
}

function findMatch(src: string, predicate: (tags: string[]) => boolean) {
  const matches = emitTsScopeCaptures(src, 'test.ts');
  return matches.find((m) => predicate(Object.keys(m)));
}

function countMatches(src: string, predicate: (tags: string[]) => boolean): number {
  const matches = emitTsScopeCaptures(src, 'test.ts');
  return matches.filter((m) => predicate(Object.keys(m))).length;
}

describe('emitTsScopeCaptures — scopes', () => {
  it('captures the program as @scope.module', () => {
    const all = tagsFor('class A { }');
    expect(all.some((t) => t.includes('@scope.module'))).toBe(true);
  });

  it('parses large cache-miss files with the adaptive tree-sitter buffer', () => {
    const padding = 'x'.repeat(600 * 1024);
    const match = findMatch(`// ${padding}\nclass Big { afterPadding(): void {} }`, (t) =>
      t.includes('@declaration.method'),
    );
    expect(match).toBeDefined();
    expect(match!['@declaration.name'].text).toBe('afterPadding');
  });

  it('parses UTF-8-heavy cache-miss files with a byte-sized buffer', () => {
    const padding = '漢'.repeat(190_000);
    const match = findMatch(`// ${padding}\nclass Big { afterPadding(): void {} }`, (t) =>
      t.includes('@declaration.method'),
    );
    expect(match).toBeDefined();
    expect(match!['@declaration.name'].text).toBe('afterPadding');
  });

  it('captures internal_module as @scope.namespace', () => {
    const all = tagsFor('namespace Foo { class A { } }');
    expect(all.some((t) => t.includes('@scope.namespace'))).toBe(true);
  });

  it('captures nested namespaces (namespace A.B)', () => {
    // `namespace A.B { ... }` desugars to nested internal_module; we emit
    // @scope.namespace for the outer one. The grammar represents this as
    // a single internal_module with a nested_identifier name.
    const all = tagsFor('namespace A.B { class C { } }');
    expect(all.some((t) => t.includes('@scope.namespace'))).toBe(true);
  });

  it('captures classes, interfaces, enums, abstract classes as @scope.class', () => {
    // All four class-like kinds collapse to @scope.class at the scope
    // layer because they share member-holding scope semantics. Declaration
    // tags distinguish them.
    const src = `
      class A { }
      abstract class B { }
      interface C { }
      enum D { V }
    `;
    const count = countMatches(src, (t) => t.includes('@scope.class'));
    expect(count).toBe(4);
  });

  it('captures type aliases with object_type as @scope.class', () => {
    // Structural types with named members are class-like for scope
    // purposes (members are declarations attached to a named scope).
    // This is what the field-extractor's type-alias-with-object-type
    // handling expects.
    const all = tagsFor('type User = { name: string; save(): void }');
    expect(all.some((t) => t.includes('@scope.class'))).toBe(true);
  });

  it('captures functions, methods, arrows, generators, signatures as @scope.function', () => {
    const src = `
      function f() { }
      function* gen() { }
      const arrow = () => { };
      const fnExpr = function() { };
      class A {
        m() { }
        constructor() { }
        get x() { return 1; }
        set x(v) { }
      }
      interface I { m(): void }
      abstract class B { abstract m(): void }
      function overload(x: string): void;
      function overload(x: number): void;
      function overload(x: any) { }
    `;
    const count = countMatches(src, (t) => t.includes('@scope.function'));
    // 1 fn + 1 gen + 1 arrow + 1 fnExpr + 4 methods (m,ctor,get x,set x)
    //   + 1 interface method signature + 1 abstract_method_signature
    //   + 3 overload signatures (2 sig + 1 impl) = 13
    expect(count).toBe(13);
  });
});

describe('emitTsScopeCaptures — declarations', () => {
  it('captures class declarations with @declaration.class + @declaration.name', () => {
    const m = findMatch('class User { }', (t) => t.includes('@declaration.class'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('User');
  });

  it('captures abstract class declarations under @declaration.class', () => {
    const m = findMatch('abstract class Base { }', (t) => t.includes('@declaration.class'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('Base');
  });

  it('captures interface declarations distinctly from class declarations', () => {
    const m = findMatch('interface IUser { }', (t) => t.includes('@declaration.interface'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('IUser');
  });

  it('captures enum declarations under @declaration.enum', () => {
    const m = findMatch('enum Status { A, B }', (t) => t.includes('@declaration.enum'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('Status');
  });

  // The tag is `@declaration.type_alias`, matching Kotlin and Dart. It was
  // `@declaration.type`, which `normalizeNodeLabel` does not recognize — it
  // accepts `typealias` / `type_alias` and has no `type` case — so the capture
  // fired but mapped to NO label and TypeScript aliases produced no
  // scope-resolution def at all. This test passed the whole time because it
  // asserted only that the capture existed, never that it resolved to
  // anything; the label assertion below is what stops a dead tag being pinned
  // again.
  it('captures type-alias declarations under @declaration.type_alias', () => {
    const m = findMatch('type ID = string;', (t) => t.includes('@declaration.type_alias'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('ID');
  });

  it('maps the type-alias capture to a real NodeLabel', () => {
    const m = findMatch('type ID = string;', (t) => t.includes('@declaration.type_alias'));
    const anchor = Object.keys(m!).find(
      (k) => k.startsWith('@declaration.') && k !== '@declaration.name',
    );
    expect(anchor).toBeDefined();
    // The kind string the extractor derives from the anchor must be one
    // `normalizeNodeLabel` accepts, or the declaration silently vanishes.
    const kind = anchor!.slice('@declaration.'.length);
    expect(['typealias', 'type_alias']).toContain(kind);
  });

  it('captures namespace declarations under @declaration.namespace', () => {
    const m = findMatch('namespace NS { class A {} }', (t) => t.includes('@declaration.namespace'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('NS');
  });

  it('captures function declarations with their name', () => {
    const m = findMatch('function compute() { }', (t) => t.includes('@declaration.function'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('compute');
  });

  it('captures function_signature (overload decl) under @declaration.function', () => {
    // `function f(x: string): void;` is a function_signature (no body).
    // Needed so the extractor sees all overload decls and can dedup by
    // parameterTypes.
    const m = findMatch('function f(x: string): void;', (t) => t.includes('@declaration.function'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('f');
  });

  it('captures generator function declarations', () => {
    const m = findMatch('function* gen() { yield 1; }', (t) => t.includes('@declaration.function'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('gen');
  });

  it('captures `const fn = () => {}` as both @declaration.function and @declaration.variable', () => {
    // Dual classification is load-bearing: downstream consumers expect a
    // Function def for call targets + a Variable def for name resolution.
    // The central extractor dedupes by node position via FUNCTION_NODE_TYPES.
    const src = 'const fn = () => { };';
    const fnCount = countMatches(src, (t) => t.includes('@declaration.function'));
    const varCount = countMatches(src, (t) => t.includes('@declaration.variable'));
    expect(fnCount).toBe(1);
    expect(varCount).toBe(1);
  });

  it('captures method_definition, abstract_method_signature, method_signature under @declaration.method', () => {
    const src = `
      class A {
        m() { }
      }
      abstract class B {
        abstract m(): void;
      }
      interface I {
        m(): void;
      }
    `;
    const count = countMatches(src, (t) => t.includes('@declaration.method'));
    expect(count).toBe(3);
  });

  it('captures private (#) methods under @declaration.method', () => {
    // ES2022 private methods use private_property_identifier, not
    // property_identifier — covered by a distinct pattern.
    const m = findMatch('class A { #secret() { } }', (t) => t.includes('@declaration.method'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('#secret');
  });

  it('captures class fields under @declaration.property', () => {
    const m = findMatch('class A { x: number = 1; }', (t) => t.includes('@declaration.property'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('x');
  });

  it('captures private (#) fields under @declaration.property', () => {
    const m = findMatch('class A { #x: number = 1; }', (t) => t.includes('@declaration.property'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('#x');
  });

  it('captures parameter properties as both @declaration.property AND @type-binding.parameter', () => {
    // `constructor(public name: string)` is TypeScript syntactic sugar
    // for: declare a `name` field AND a `name` parameter. Both bindings
    // must fire so (a) the field is visible for `this.name` and (b) the
    // parameter binds as a typed local in the constructor scope.
    const src = 'class A { constructor(public readonly name: string, private age: number) { } }';

    const propCount = countMatches(src, (t) => t.includes('@declaration.property'));
    expect(propCount).toBe(2);

    const paramCount = countMatches(src, (t) => t.includes('@type-binding.parameter'));
    expect(paramCount).toBe(2);
  });

  it('captures `let x: number`, `const y`, `var z` under @declaration.variable', () => {
    const src = 'let x: number = 1; const y = 2; var z = 3;';
    const count = countMatches(src, (t) => t.includes('@declaration.variable'));
    expect(count).toBe(3);
  });
});

describe('emitTsScopeCaptures — imports (decomposed)', () => {
  it('decomposes each import form into @import.statement + @import.kind markers', () => {
    // `import { A } from './a'`          → 1 match (named)
    // `import B from './b'`              → 1 match (default)
    // `import * as ns from './ns'`       → 1 match (namespace)
    // `import './polyfill'`              → 1 match (side-effect; file-level edge only)
    const src = `
      import { A } from './a';
      import B from './b';
      import * as ns from './ns';
      import './polyfill';
    `;
    const count = countMatches(src, (t) => t.includes('@import.statement'));
    expect(count).toBe(4);

    // Each has the corresponding @import.kind marker.
    const kinds = tagsFor(src)
      .filter((tags) => tags.includes('@import.statement'))
      .map((tags) => {
        const idx = tags.findIndex((t) => t === '@import.kind');
        return idx >= 0 ? tags[idx] : null;
      });
    expect(kinds).toHaveLength(4);
  });

  it('decomposes multi-specifier imports into one match per name', () => {
    // `import D, { X, Y as Z } from './m'` → 3 matches
    //   default D, named X, named-alias Y→Z
    const src = "import D, { X, Y as Z } from './m';";
    const importMatches = tagsFor(src).filter((tags) => tags.includes('@import.statement'));
    expect(importMatches).toHaveLength(3);

    const m = findMatch(src, (t) => t.includes('@import.statement'));
    expect(m).toBeDefined();
    expect(m!['@import.source'].text).toBe('./m');
  });

  it('decomposes re-exports with `from` source into @import.statement + kind markers', () => {
    // `export { A } from './a'`          → 1 match (reexport)
    // `export * from './b'`              → 1 match (reexport-wildcard)
    // `export * as ns from './c'`        → 1 match (reexport-namespace)
    // `export type { T } from './t'`     → 1 match (reexport; type-only folds in)
    const src = `
      export { A } from './a';
      export * from './b';
      export * as ns from './c';
      export type { T } from './t';
    `;
    const count = countMatches(src, (t) => t.includes('@import.statement'));
    expect(count).toBe(4);
  });

  it('does NOT capture local (non-reexport) `export { X }` as @import.statement', () => {
    const src = 'const X = 1; export { X };';
    const count = countMatches(src, (t) => t.includes('@import.statement'));
    expect(count).toBe(0);
  });

  it.each(['test.ts', 'test.tsx'])(
    'keeps inline import types separate from values in %s',
    (file) => {
      const type = 'import("./api", { with: { "resolution-mode": "require" } }).A.B.Item<T>';
      const source = `let x: ${type}; let y: typeof import("./api").Item; const z = import("./api");`;
      const matches = emitTsScopeCaptures(source, file);
      const imports = matches.filter((m) => m['@import.statement']);
      expect(imports.map((m) => [m['@import.kind'].text, !!m['@import.type-only']])).toEqual([
        ['side-effect', true],
        ['side-effect', true],
        ['dynamic', false],
      ]);
      expect(imports[0]['@import.loader'].text).toBe('require');
      const refs = matches.filter((m) => m['@reference.lookup-purpose']?.text === 'type');
      expect(refs).toHaveLength(1);
      expect(refs[0]['@reference.name'].text).toBe('Item');
      expect(refs[0]['@reference.qualified-name'].text).toBe('A.B.Item');
      expect(refs[0]['@reference.type_reference'].text).toBe(type);
      const request = imports[0]['@import.statement'];
      expect(request.text).toBe(type.slice(0, type.indexOf('.A.B')));
      expect(request.range.startCol).toBe(source.indexOf('import('));
      expect(request.range.endCol).toBe(source.indexOf('.A.B'));
      expect(refs[0]['@reference.type_reference'].range.endCol).toBe(source.indexOf(';'));
      expect(matches.some((m) => m['@reference.read.member'])).toBe(false);
    },
  );

  it('captures deferred imports with comments and leaves import.meta alone', () => {
    const source =
      'import /* module */ . /* phase */ defer("./api"); import.meta.resolve("./other");';
    const imports = emitTsScopeCaptures(source, 'test.ts').filter((m) => m['@import.statement']);
    expect(imports.map((m) => [m['@import.kind'].text, m['@import.source'].text])).toEqual([
      ['dynamic', './api'],
    ]);
  });

  it('decomposes dynamic `import()` calls into @import.statement + kind=dynamic', () => {
    const src = "const m = import('./m');";
    const m = findMatch(src, (t) => t.includes('@import.statement'));
    expect(m).toBeDefined();
    expect(m!['@import.kind'].text).toBe('dynamic');
    expect(m!['@import.source'].text).toBe('./m');
  });

  it('marks literal dynamic imports with @import.literal so the interpreter can flag them resolvable', () => {
    const src = "const m = import('./m');";
    const m = findMatch(src, (t) => t.includes('@import.statement'));
    expect(m).toBeDefined();
    expect(m!['@import.literal']).toBeDefined();
  });

  it('does NOT mark non-literal dynamic imports with @import.literal', () => {
    const src = 'const m = import(spec);';
    const m = findMatch(src, (t) => t.includes('@import.statement'));
    expect(m).toBeDefined();
    expect(m!['@import.literal']).toBeUndefined();
  });

  it('emits a synthetic @declaration.namespace for `export * as ns from "./m"` (barrel binding)', () => {
    const src = "export * as Models from './base';";
    const m = findMatch(src, (t) => t.includes('@declaration.namespace'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('Models');
  });
});

it('captures resource bindings while preserving an ordinary use of the name using', () => {
  const source = 'async function f() { using a = open(); await using b = open(); using[0] = a; }';
  const matches = emitTsScopeCaptures(source, 'test.ts');
  expect(
    matches.filter((m) => m['@declaration.variable']).map((m) => m['@declaration.name'].text),
  ).toEqual(['a', 'b']);
});

describe('emitTsScopeCaptures — type bindings', () => {
  it.each([
    '(flag ? new Repo() : new User())',
    '(factory())',
    '(new models[key].Repo())',
    '(new (flag ? models : other).Repo())',
    '(new (factory()).Repo())',
  ])('does not infer a concrete constructor from %s', (initializer) => {
    expect(
      findMatch(`const result = ${initializer};`, (tags) =>
        tags.includes('@type-binding.constructor'),
      ),
    ).toBeUndefined();
  });

  it('records the identifiers of a statically qualified constructor', () => {
    const binding = findMatch('const value = (new models /* namespace */ . User());', (tags) =>
      tags.includes('@type-binding.constructor'),
    );
    expect(binding?.['@type-binding.type'].text).toBe('models.User');
  });

  it.each(['test.ts', 'test.tsx'])('keeps a direct cast on a member constructor in %s', (file) => {
    const captures = emitTsScopeCaptures('const value = new models.User() as User;', file);
    const targets = (tag: string) =>
      captures
        .filter((match) => match[tag] && match['@type-binding.name']?.text === 'value')
        .map((match) => match['@type-binding.type'].text);

    expect(targets('@type-binding.assertion')).toEqual(['User']);
    expect(targets('@type-binding.constructor')).toEqual(['models.User']);
  });

  it.each(['test.ts', 'test.tsx'])('walks comments in a const assertion once in %s', (file) => {
    const source = `const value = (new models.User() as ${'/*comment*/'.repeat(64)} const);`;
    const tree = getTsParser(file).parse(source);
    if (!tree) throw new Error('Expected an assertion syntax tree');
    const comment = tree.rootNode.descendantsOfType('comment')[0];
    const previous = vi.spyOn(
      Object.getPrototypeOf(comment) as typeof comment,
      'previousNamedSibling',
      'get',
    );
    try {
      const captures = emitTsScopeCaptures(source, file, tree);
      expect(
        captures
          .filter((m) => m['@type-binding.constructor'])
          .map((m) => m['@type-binding.type'].text),
      ).toEqual(['models.User']);
      expect(captures.some((m) => m['@type-binding.assertion'])).toBe(false);
      expect(previous).not.toHaveBeenCalled();
    } finally {
      previous.mockRestore();
    }
  });

  it.each(['order.ts', 'order.tsx'])(
    'orders reversed blocks of destructured bindings in %s',
    (file) => {
      const fields = Array.from({ length: 64 }, (_, i) => `field${i}:a`).join(',');
      const source = [
        'var a = (new User());',
        'var {' + fields + '} = left;',
        '\n'.repeat(255),
        'var {' + fields + '} = right;',
      ].join('\n');
      const sort = vi.spyOn(Array.prototype, 'sort');
      try {
        const captures = emitTsScopeCaptures(source, file);
        const bindings = captures.filter(
          (match) => match['@type-binding.name']?.text === 'a' && match['@type-binding.type'],
        );
        expect(bindings.map((match) => match['@type-binding.type'].text)).toEqual([
          'User',
          ...['left', 'right'].flatMap((receiver) =>
            Array.from({ length: 64 }, (_, i) => `${receiver}.field${i}`),
          ),
        ]);
        expect(sort.mock.contexts.some((array) => array[0]?.['@type-binding.name'])).toBe(false);
      } finally {
        sort.mockRestore();
      }
    },
  );

  it('captures parameter annotations (object types)', () => {
    // Primitive annotations (`x: number`) fire separately via the
    // predefined_type pattern; object-typed parameters are what the
    // receiver-bound dispatch actually consumes.
    const m = findMatch('function f(u: User) { }', (t) => t.includes('@type-binding.parameter'));
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe('u');
    expect(m!['@type-binding.type'].text).toBe('User');
  });

  it('captures variable annotations', () => {
    const m = findMatch('const u: User = x;', (t) => t.includes('@type-binding.annotation'));
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe('u');
    expect(m!['@type-binding.type'].text).toBe('User');
  });

  it('captures constructor-inferred `const u = new User()`', () => {
    const m = findMatch('const u = new User();', (t) => t.includes('@type-binding.constructor'));
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe('u');
    expect(m!['@type-binding.type'].text).toBe('User');
  });

  it('captures qualified constructor `const u = new ns.User()`', () => {
    const m = findMatch('const u = new ns.User();', (t) => t.includes('@type-binding.constructor'));
    expect(m).toBeDefined();
    // member_expression text is the dotted path; resolver handles.
    expect(m!['@type-binding.type'].text).toBe('ns.User');
  });

  it('captures call-result alias `const u = factory()`', () => {
    const m = findMatch('const u = factory();', (t) => t.includes('@type-binding.alias'));
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe('u');
    expect(m!['@type-binding.type'].text).toBe('factory');
  });

  it('captures member-call alias `const u = svc.getUser()`', () => {
    const m = findMatch('const u = svc.getUser();', (t) => t.includes('@type-binding.alias'));
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe('u');
    expect(m!['@type-binding.type'].text).toBe('svc.getUser');
  });

  it('captures await alias `const u = await factory()`', () => {
    const m = findMatch('async function f() { const u = await factory(); }', (t) =>
      t.includes('@type-binding.alias'),
    );
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe('u');
    expect(m!['@type-binding.type'].text).toBe('factory');
  });

  it('captures identifier alias `const u2 = u`', () => {
    const m = findMatch('const u2 = u;', (t) => t.includes('@type-binding.alias'));
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe('u2');
    expect(m!['@type-binding.type'].text).toBe('u');
  });

  it('captures `as` assertion `const u = x as User`', () => {
    const m = findMatch('const u = x as User;', (t) => t.includes('@type-binding.assertion'));
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe('u');
    expect(m!['@type-binding.type'].text).toBe('User');
  });

  it('documents limitation: member-expression `instanceof` narrowing is not synthesized', () => {
    const m = findMatch('if (user.address instanceof Address) { user.address.save(); }', (t) =>
      t.includes('@type-binding.assertion'),
    );
    expect(m).toBeUndefined();
  });

  it('captures class field annotations', () => {
    // Field-level @type-binding.annotation and @declaration.property fire
    // as separate matches (different query patterns), not combined on one
    // match. Both must be present — @declaration.property so the field is
    // visible as a class-scope member, @type-binding.annotation so
    // `this.city.save()` can resolve via the type chain.
    const src = 'class A { city: City; }';

    const annotation = findMatch(src, (t) => t.includes('@type-binding.annotation'));
    expect(annotation).toBeDefined();
    expect(annotation!['@type-binding.name'].text).toBe('city');
    expect(annotation!['@type-binding.type'].text).toBe('City');

    const decl = findMatch(src, (t) => t.includes('@declaration.property'));
    expect(decl).toBeDefined();
    expect(decl!['@declaration.name'].text).toBe('city');
  });

  it('captures method return type `save(): User { }`', () => {
    const m = findMatch('class A { save(): User { return this; } }', (t) =>
      t.includes('@type-binding.return'),
    );
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe('save');
    expect(m!['@type-binding.type'].text).toBe('User');
  });

  it('captures function return type `function f(): User { }`', () => {
    const m = findMatch('function f(): User { return null; }', (t) =>
      t.includes('@type-binding.return'),
    );
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe('f');
    expect(m!['@type-binding.type'].text).toBe('User');
  });

  it('captures for-of element binding `for (const u of users)`', () => {
    // u binds to `users` (the iterable identifier); chain-follow unwraps
    // via stripGeneric in interpret.ts.
    const m = findMatch(
      'function f() { for (const u of users) { u.save(); } }',
      (t) => t.includes('@type-binding.alias') && !t.includes('@reference.call.member'),
    );
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe('u');
    expect(m!['@type-binding.type'].text).toBe('users');
  });

  it('marks a `var` that redeclares its own parameter a write, with no claim of its own', () => {
    // `var` is function-scoped: it names the parameter's variable (#4483).
    const src = [
      'function f(x: Base, xs: Sub[]) {',
      '  var x = new Sub();',
      '  for (var x of xs) {}',
      '  var y = new Sub();',
      '  function inner() { var x = new Sub(); }',
      '}',
    ].join('\n');
    const matches = emitTsScopeCaptures(src, 'test.ts');
    const facts = matches
      .filter((m) => m['@type-binding.name']?.text === 'x' && !m['@type-binding.parameter'])
      .map((m) => [m['@type-binding.name'].range.startLine, !!m['@type-binding.write']]);
    // The inner function's `var x` declares its own variable.
    expect(facts).toEqual([
      [2, true],
      [3, true],
      [5, false],
    ]);
    const y = matches.find((m) => m['@type-binding.name']?.text === 'y');
    expect(y?.['@type-binding.write']).toBeUndefined();
    const claims = (scope: string) => {
      const m = matches.find((match) => match['@scope.function']?.text.startsWith(scope));
      return JSON.parse(m?.['@scope.name-claims']?.text ?? '[]') as Array<{
        name: string;
        isParameter?: true;
      }>;
    };
    expect(claims('function f').filter((c) => c.name === 'x')).toEqual([
      expect.objectContaining({ isParameter: true }),
    ]);
    expect(claims('function inner').filter((c) => c.name === 'x')).toHaveLength(1);
  });

  it('filters additional parameter writes even with no var redeclarations', () => {
    const src = 'function f(x: Base, y: Base) { x = new Sub(); y = new Sub(); }';
    const matches = [...emitTsScopeCaptures(src, 'test.ts')];
    const writes = matches.filter((match) => match['@type-binding.write']);
    expect(writes).toHaveLength(2);
    const first = sourceRangeKey(writes[0]['@type-binding.name'].range);
    dropRebindingFacts(matches, new Set(), new Set([first]));
    expect(matches.filter((match) => match['@type-binding.write'])).toEqual([writes[1]]);
    expect(matches.filter((match) => match['@type-binding.parameter'])).toHaveLength(2);
    expect(matches.filter((match) => match['@reference.call.constructor'])).toHaveLength(2);
  });

  it('preserves typed destructured parameters while dropping their assignment facts', () => {
    const src = [
      'function f({ x }: { x: Base }, { y }: Props, { z }, xs: Sub[]) {',
      '  var x = new Sub();',
      '  x = new Sub();',
      '  for (x of xs) {}',
      '  if (xs) { y = new Sub(); }',
      '  { let y = new Sub(); }',
      '  z = new Sub();',
      '}',
    ].join('\n');
    const matches = emitTsScopeCaptures(src, 'test.ts');
    const carrier = matches.find(
      (m) => m['@type-binding.parameter'] && m['@type-binding.type']?.text === 'Props',
    )?.['@type-binding.name']?.text;
    expect(carrier).toBeDefined();
    const facts = matches
      .filter((m) => ['x', 'y', 'z'].includes(m['@type-binding.name']?.text ?? ''))
      .map((m) => [
        m['@type-binding.name'].text,
        m['@type-binding.name'].range.startLine,
        m['@type-binding.type']?.text,
        !!m['@type-binding.parameter'],
        !!m['@type-binding.write'],
      ]);
    // The block's local y and the write to untyped z keep their own facts.
    expect(facts).toEqual([
      ['y', 6, 'Sub', false, false],
      ['z', 7, 'Sub', false, true],
      ['x', 1, 'Base', true, false],
      ['y', 1, `${carrier}.y`, true, false],
    ]);
  });

  it('drops the type facts of a write that spells the destructured parameter differently', () => {
    // An escaped name and its plain spelling are one variable (#4483).
    for (const src of [
      String.raw`function f({ \u0078 }: { x: Base }) { x = new Sub(); }`,
      String.raw`function f({ x }: { x: Base }) { \u0078 = new Sub(); }`,
    ]) {
      const facts = emitTsScopeCaptures(src, 'test.ts').filter((m) => m['@type-binding.name']);
      expect(facts).toHaveLength(1);
      expect(facts[0]).toMatchObject({
        '@type-binding.name': { text: 'x' },
        '@type-binding.type': { text: 'Base' },
        '@type-binding.parameter': expect.anything(),
      });
      expect(facts[0]['@type-binding.write']).toBeUndefined();
    }
  });
});

describe('emitTsScopeCaptures — references', () => {
  it('captures free calls `factory()`', () => {
    const m = findMatch('function f() { factory(); }', (t) => t.includes('@reference.call.free'));
    expect(m).toBeDefined();
    expect(m!['@reference.name'].text).toBe('factory');
  });

  it('captures member calls `obj.method()`', () => {
    const m = findMatch('function f() { obj.method(); }', (t) =>
      t.includes('@reference.call.member'),
    );
    expect(m).toBeDefined();
    expect(m!['@reference.name'].text).toBe('method');
    expect(m!['@reference.receiver'].text).toBe('obj');
  });

  it.each([
    'svc!',
    '(svc)',
    '(svc)!',
    '((svc)!)',
    '(/* leading */ svc)',
    '(svc! /* trailing */)',
    '((((svc))))',
    '((((/* checked */ svc)!)))',
  ])('captures the name and original range of the receiver in %s.run()', (expression) => {
    const call = findMatch(`${expression}.run();`, (tags) =>
      tags.includes('@reference.call.member'),
    );
    expect(call).toMatchObject({
      '@reference.name': { text: 'run' },
      '@reference.receiver': {
        text: 'svc',
        range: { startLine: 1, startCol: 0, endLine: 1, endCol: expression.length },
      },
    });
  });

  it('captures `this.method()` — this is a named node, receiver captured via (_)', () => {
    // C#'s query needs explicit "this" / "base" patterns because those
    // tokens are anonymous; TS's (this) is a NAMED node, so the (_)
    // wildcard catches it uniformly with identifier receivers.
    const m = findMatch(
      'class A { m() { this.save(); } }',
      (t) => t.includes('@reference.call.member') && t.includes('@reference.receiver'),
    );
    expect(m).toBeDefined();
    expect(m!['@reference.receiver'].text).toBe('this');
    expect(m!['@reference.name'].text).toBe('save');
  });

  it('captures `super.method()` — super is a named node too', () => {
    const m = findMatch(
      'class A extends B { m() { super.save(); } }',
      (t) => t.includes('@reference.call.member') && t.includes('@reference.receiver'),
    );
    expect(m).toBeDefined();
    // Multiple member calls in this fixture (just one expected though)
    expect(m!['@reference.receiver'].text).toBe('super');
    expect(m!['@reference.name'].text).toBe('save');
  });

  it('captures optional-chaining member calls `obj?.m()`', () => {
    // The optional_chain node sits between object and property but
    // doesn't block the named fields, so the same member_expression
    // pattern matches. Downstream impact: `?.` calls appear as normal
    // member calls — the null-safety aspect isn't part of the graph.
    const m = findMatch('function f() { obj?.m(); }', (t) => t.includes('@reference.call.member'));
    expect(m).toBeDefined();
    expect(m!['@reference.name'].text).toBe('m');
    expect(m!['@reference.receiver'].text).toBe('obj');
  });

  it('captures constructor calls `new User()`', () => {
    const m = findMatch('function f() { new User(); }', (t) =>
      t.includes('@reference.call.constructor'),
    );
    expect(m).toBeDefined();
    expect(m!['@reference.name'].text).toBe('User');
  });

  it('captures qualified constructor calls `new ns.User()`', () => {
    const m = findMatch('function f() { new ns.User(); }', (t) =>
      t.includes('@reference.call.constructor.qualified'),
    );
    expect(m).toBeDefined();
    expect(m!['@reference.call.constructor.qualified'].text).toBe('ns.User');
  });

  it('captures member writes `obj.x = 1`', () => {
    const m = findMatch('function f() { obj.x = 1; }', (t) =>
      t.includes('@reference.write.member'),
    );
    expect(m).toBeDefined();
    expect(m!['@reference.name'].text).toBe('x');
    expect(m!['@reference.receiver'].text).toBe('obj');
  });

  it('captures compound assignment writes `obj.x += 1`', () => {
    const m = findMatch('function f() { obj.x += 1; }', (t) =>
      t.includes('@reference.write.member'),
    );
    expect(m).toBeDefined();
    expect(m!['@reference.name'].text).toBe('x');
    expect(m!['@reference.receiver'].text).toBe('obj');
  });
});

describe('emitTsScopeCaptures — edge cases', () => {
  it('does not crash on parse errors (recovery)', () => {
    // tree-sitter recovers from syntax errors by producing ERROR nodes;
    // the query should still produce captures from valid subtrees.
    const src = 'function f( { const x = 1; } class B { }';
    expect(() => emitTsScopeCaptures(src, 'test.ts')).not.toThrow();
  });

  it('does not emit duplicate captures for the same node across multiple pattern hits', () => {
    // If two patterns matched the same capture position we'd see the
    // same tag repeated on a match. Sanity check the grouping doesn't
    // collapse distinct tags.
    const matches = emitTsScopeCaptures('class A { m() { } }', 'test.ts');
    for (const m of matches) {
      const tags = Object.keys(m);
      expect(new Set(tags).size).toBe(tags.length);
    }
  });

  it('handles empty input gracefully', () => {
    expect(() => emitTsScopeCaptures('', 'test.ts')).not.toThrow();
  });
});

describe('emitTsScopeCaptures — #1876 array-method-callback narrowing', () => {
  // True when some match carries `tag` and its @declaration.name is `name`.
  const declWithName = (src: string, tag: string, name: string): boolean =>
    emitTsScopeCaptures(src, 'test.ts').some(
      (m) => m[tag] !== undefined && m['@declaration.name']?.text === name,
    );
  const countTag = (src: string, tag: string): number =>
    emitTsScopeCaptures(src, 'test.ts').filter((m) => m[tag] !== undefined).length;

  it('does not emit @declaration.function for `const x = arr.map(a => …)`', () => {
    const src = 'const exportData = accountsList.map((account) => ({ id: account.id }));';
    expect(declWithName(src, '@declaration.variable', 'exportData')).toBe(true);
    expect(declWithName(src, '@declaration.function', 'exportData')).toBe(false);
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
    expect(declWithName(src, '@declaration.function', 'x')).toBe(false);
    expect(declWithName(src, '@declaration.variable', 'x')).toBe(true);
  });

  it('keeps @declaration.function for an identifier-callee HOC (forwardRef)', () => {
    const src = 'const Button = forwardRef((props, ref) => null);';
    expect(declWithName(src, '@declaration.function', 'Button')).toBe(true);
  });

  it('keeps @declaration.function for useCallback (identifier callee, unchanged this round)', () => {
    const src = 'const cb = useCallback(() => doThing(), []);';
    expect(declWithName(src, '@declaration.function', 'cb')).toBe(true);
  });

  it('keeps dual classification for a direct arrow `const fn = () => {}`', () => {
    const src = 'const fn = () => { doThing(); };';
    expect(declWithName(src, '@declaration.function', 'fn')).toBe(true);
    expect(declWithName(src, '@declaration.variable', 'fn')).toBe(true);
  });

  it('keeps @declaration.function for a non-array fluent-API member call (accepted limitation)', () => {
    const src = 'const q = qb.where((row) => row.ok);';
    expect(declWithName(src, '@declaration.function', 'q')).toBe(true);
  });

  it('suppresses an in-set method name on a NON-array receiver (accepted receiver-blind limitation)', () => {
    // Receiver-blind by design — see array-callback.ts. An in-set method name
    // on a non-array receiver (RxJS observable, Map/Set, query builder) also
    // loses its Function def. Accepted: the binding holds a value, not a callable.
    const src = 'const stream = source$.map((event) => handle(event));';
    expect(declWithName(src, '@declaration.function', 'stream')).toBe(false);
    expect(declWithName(src, '@declaration.variable', 'stream')).toBe(true);
  });

  it('suppresses the outer .map() callback in a chained array call', () => {
    const src = 'const x = arr.filter((a) => a).map((b) => b);';
    expect(declWithName(src, '@declaration.function', 'x')).toBe(false);
    expect(declWithName(src, '@declaration.variable', 'x')).toBe(true);
  });

  it('suppresses through an export_statement wrapper', () => {
    const src = 'export const x = arr.map((a) => a);';
    expect(declWithName(src, '@declaration.function', 'x')).toBe(false);
    expect(declWithName(src, '@declaration.variable', 'x')).toBe(true);
  });

  it('suppresses a function_expression callback', () => {
    const src = 'const x = arr.map(function (a) { return a; });';
    expect(declWithName(src, '@declaration.function', 'x')).toBe(false);
    expect(declWithName(src, '@declaration.variable', 'x')).toBe(true);
  });

  it('suppresses an optional-chained array call `arr?.map(...)`', () => {
    const src = 'const x = arr?.map((a) => a);';
    expect(declWithName(src, '@declaration.function', 'x')).toBe(false);
  });

  it('suppresses a parenthesized callee `(arr.map)(cb)`', () => {
    const src = 'const x = (arr.map)((a) => a);';
    expect(declWithName(src, '@declaration.function', 'x')).toBe(false);
  });

  it('suppresses a computed callee `arr["map"](cb)`', () => {
    const src = 'const x = arr["map"]((a) => a);';
    expect(declWithName(src, '@declaration.function', 'x')).toBe(false);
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
    const matches = emitTsScopeCaptures(
      'export default React.memo((props) => props);',
      'routes/health-check.tsx',
    );
    expect(
      matches.some(
        (m) =>
          m['@declaration.function'] !== undefined &&
          m['@declaration.name']?.text === 'health-check',
      ),
    ).toBe(true);
  });
});

describe('emitTsScopeCaptures — curried pair HOC wrappers (tRPC withAuth)', () => {
  const declWithName = (src: string, tag: string, name: string): boolean =>
    emitTsScopeCaptures(src, 'test.ts').some(
      (m) => m[tag] !== undefined && m['@declaration.name']?.text === name,
    );

  it('names create: publicProcedure.mutation(withAuth(async () => {}))', () => {
    const src = 'const r = { create: publicProcedure.mutation(withAuth(async () => {})) };';
    expect(declWithName(src, '@declaration.function', 'create')).toBe(true);
  });

  it('names identifier-callee create: mutation(withAuth(function () {}))', () => {
    const src = 'const r = { create: mutation(withAuth(function () { return null; })) };';
    expect(declWithName(src, '@declaration.function', 'create')).toBe(true);
  });

  it('names quoted-key create: publicProcedure.query(withAuth(async () => {}))', () => {
    const src = "const r = { 'create': publicProcedure.query(withAuth(async () => {})) };";
    expect(declWithName(src, '@declaration.function', 'create')).toBe(true);
  });

  it('does not name variable-level nested HOC memo(forwardRef(...)) as Function', () => {
    const src = 'const Wrapped = memo(forwardRef(() => null));';
    expect(declWithName(src, '@declaration.function', 'Wrapped')).toBe(false);
    expect(declWithName(src, '@declaration.variable', 'Wrapped')).toBe(true);
  });
});

describe('emitTsScopeCaptures — value-position references (#2437)', () => {
  it('captures a longhand pair value identifier as @reference.value-ref with its key', () => {
    const match = findMatch(
      'function emitHook(): void {}\nexport const provider = { emitScopeCaptures: emitHook };',
      (t) => t.includes('@reference.value-ref'),
    );
    expect(match).toBeDefined();
    expect(match!['@reference.name'].text).toBe('emitHook');
    expect(match!['@reference.property-key'].text).toBe('emitScopeCaptures');
  });

  it('captures a shorthand property as @reference.value-ref with key = name', () => {
    const match = findMatch(
      'function emitHook(): void {}\nexport const provider = { emitHook };',
      (t) => t.includes('@reference.value-ref'),
    );
    expect(match).toBeDefined();
    expect(match!['@reference.name'].text).toBe('emitHook');
    expect(match!['@reference.property-key'].text).toBe('emitHook');
  });

  it('does not fire on destructuring shorthand', () => {
    expect(
      countMatches('const o = { a: 1 };\nconst { a } = o;', (t) =>
        t.includes('@reference.value-ref'),
      ),
    ).toBe(0);
  });

  it('does not fire on a pair whose value is a call expression', () => {
    expect(
      countMatches(
        'function make(): number { return 1; }\nexport const provider = { cfgVisitor: make() };',
        (t) => t.includes('@reference.value-ref'),
      ),
    ).toBe(0);
  });
});

describe('emitTsScopeCaptures — callable-flow direct-callee-name under `await f<T>(...)` (#1432)', () => {
  // tree-sitter-typescript parses `await f<T>(x)` as
  // `call_expression(function: await_expression(f), type_arguments, arguments)`
  // — the await wraps the CALLEE, not the call. Since #1432 the shared reader
  // names a callee only for a direct designator; without unwrapping the await
  // that gate dropped `f`, so a callback passed to an awaited generic call
  // could no longer be joined to `f`'s formal by name (the un-awaited
  // spelling `f<T>(x)` kept it). A member callee (`svc.verify<T>(x)`) must
  // stay nameless either way: naming it fanned the argument out to every
  // same-named callable in the repo.
  const src = `
async function verifyToken<T>(token: string, onDone: () => void): Promise<T> { onDone(); return {} as T; }
const svc = { verify<T>(token: string, onDone: () => void): Promise<T> { onDone(); return Promise.resolve({} as T); } };
export async function run(token: string) {
  const a = await verifyToken<string>(token, () => {});
  const b = await svc.verify<string>(token, () => {});
  return [a, b];
}
`;
  it.each([
    ['@reference.call.free', 'verifyToken', 'verifyToken'],
    ['@reference.call.member', 'verify', undefined],
  ] as const)('links the callable argument to its %s site', (kind, name, directCallee) => {
    const matches = emitTsScopeCaptures(src, 'test.ts');
    const call = matches.find((m) => m[kind] && m['@reference.name']?.text === name)?.[kind];
    expect(call).toBeDefined();
    const argumentsAtCalls = matches
      .filter((m) => m['@callable-flow.argument'] !== undefined)
      .map((m) => ({
        range: m['@callable-flow.argument']!.range,
        source: m['@callable-flow.source']!.text,
        directCallee: m['@callable-flow.direct-callee-name']?.text,
      }));
    expect(argumentsAtCalls).toContainEqual({
      range: call?.range,
      source: '<anonymous>',
      directCallee,
    });
  });
});

it('keeps a qualified type reference without reading its namespace prefixes as values', () => {
  const name = 'api.lib.Models.More.User';
  const matches = emitTsScopeCaptures(`type T = ${name};\nconst value = ${name};`, 'test.ts');
  expect(matches.flatMap((m) => m['@reference.type_reference']?.text ?? [])).toEqual([name]);
  const reads = matches.flatMap((m) => m['@reference.read.member'] ?? []);
  expect(reads.map((read) => [read.range.startLine, read.text])).toEqual([
    [2, 'api.lib'],
    [2, 'api.lib.Models'],
    [2, 'api.lib.Models.More'],
    [2, name],
  ]);
});

describe('emitTsScopeCaptures — member reads under `await obj.m<T>()`', () => {
  // `await svc.verify<string>(t)` parses as
  // `call_expression(function: await_expression(member_expression))`, so the
  // member's parent is the await, not the call. The read-member catch-all used
  // to keep it, and the call left a read ACCESSES edge to the method as well.
  const reads = (src: string) =>
    emitTsScopeCaptures(src, 'test.ts')
      .filter((m) => m['@reference.read.member'] !== undefined)
      .map((m) => m['@reference.name']?.text);

  it('an awaited generic member call is a call, not a read', () => {
    const src = `
const svc = { verify<T>(t: string): Promise<T> { return Promise.resolve({} as T); } };
export async function run(t: string) {
  return await svc.verify<string>(t);
}
`;
    expect(reads(src)).toEqual([]);
    expect(
      emitTsScopeCaptures(src, 'test.ts')
        .filter((m) => m['@reference.call.member'] !== undefined)
        .map((m) => m['@reference.name']?.text),
    ).toContain('verify');
  });

  it('an awaited member that is not called stays a read', () => {
    expect(
      reads(`
const svc = { pending: Promise.resolve(1) };
export async function run() {
  return await svc.pending;
}
`),
    ).toEqual(['pending']);
  });
});

it('shares registration facts across a same-source grammar fallback and clears them on scope re-extraction', () => {
  const source = 'const timer = setTimeout(() => {}, 0);';
  const workerTree = parseSourceSafe(getTsParser('fallback.tsx'), source);
  const binding = workerTree.rootNode.descendantsOfType('variable_declarator')[0];
  emitTsScopeCaptures(source, 'fallback.ts', workerTree);
  expect(isRegistrationHandle(binding)).toBe(true);
  const otherSource = 'const timer = wrapper(() => {}, 0);';
  const unrelated = parseSourceSafe(getTsParser('fallback.tsx'), otherSource);
  emitTsScopeCaptures(source, 'fallback.ts', unrelated);
  expect(isRegistrationHandle(unrelated.rootNode.descendantsOfType('variable_declarator')[0])).toBe(
    false,
  );
  synthesizeTsLocalImports(workerTree.rootNode, 'fallback.ts', []);
  expect(isRegistrationHandle(binding)).toBe(false);
});

it('canonicalizes escaped names only in template type substitutions', () => {
  for (const [written, expected] of [
    ['<T extends `x${F\\u006fo}`>', '<T extends `x${Foo}`>'],
    [
      '<T extends `raw\\u0061\\${F\\u006fo}${F\\u006fo | "F\\u006fo"}end`>',
      '<T extends `raw\\u0061\\${F\\u006fo}${Foo | "F\\u006fo"}end`>',
    ],
    [
      '<T extends `a${`b${F\\u{6f}o}`}c${{id: F\\u006fo}["id"]}`>',
      '<T extends `a${`b${Foo}`}c${{id: Foo}["id"]}`>',
    ],
    ['<T extends `a${F\\u006fo /* } F\\u006fo */}c`>', '<T extends `a${Foo /* } F\\u006fo */}c`>'],
  ] as const) {
    const start = 'type Foo = "x"; class Box';
    const capture = findMatch(start + written + ' {}', (tags) =>
      tags.includes('@declaration.type-parameters'),
    )?.['@declaration.type-parameters'];
    expect(capture?.text).toBe(expected);
    expect(capture?.range).toMatchObject({
      startCol: start.length,
      endCol: start.length + written.length,
    });
  }
});

it.each([
  ['Foo[] | undefined', '', '[0]', 'index-loose'],
  ['(Foo[] | undefined)', '', '[0]', 'index-loose'],
  ['((Foo[] | null))', '', '?.[0]', 'index-access-loose'],
  ['Foo[] | (undefined)', '', '[0]', 'index-loose'],
  ['(Foo[] | (null | undefined))', 'if (xs === null) return;', '[0]', 'index-loose'],
  ['(/* list */ Foo[] | null)', 'if (xs === null) return;', '[0]', 'index'],
  ['(Foo[] | undefined)', 'if (!xs) return;', '?.[0]', 'index-access'],
  ['Foo[] | undefined', 'if (xs) {} else return;', '[0]', 'index'],
  ['Foo[] | null', 'if (xs !== null) { /* present */ } else { throw 1; }', '?.[0]', 'index-access'],
  ['Foo[] | undefined', 'if (xs) { xs = undefined; } else return;', '[0]', 'index-loose'],
  ['Foo[] | null', 'if (xs) {} else {}', '[0]', 'index-loose'],
  ['Foo[] | null | undefined', 'if (xs !== null) {} else return;', '[0]', 'index-loose'],
  ['(Foo | undefined)[]', '', '[0]', 'index'],
])('classifies a saved read on %s after "%s" via %s as %s', (type, guard, access, route) => {
  const source = `function read(xs: ${type}) { ${guard} const item = xs.slice()${access}; }`;
  const assignment = findMatch(source, (tags) => tags.includes('@call-result-assignment.element'));
  expect(assignment?.['@call-result-assignment.element'].text).toBe(route);
});

describe('TypeScript index keys captured from module declarations', () => {
  const declarations = `
    class Box {}
    const slot = 2, flag = true, object = {}, token = Symbol(), list = [], fn = () => 1;
    let mutable = 4;
    function bool() { return false; }
    function numeric(): number { return 1; }
    function opaque(): Box { return new Box(); }
    async function later() { return true; }
    declare function external(): number;
    function multiple() { const n = 2; return n; }
    enum Choice { First }
  `;
  function operand(body: string) {
    const source = declarations + '\nexport function read(rows: any, key: number) {' + body + '}';
    const call = emitTsScopeCaptures(source, 'index.ts').find(
      (m) => m['@reference.name']?.text === 'save',
    );
    const chain = decodeReceiverChain(call?.['@reference.receiver-chain']?.text);
    expect(chain?.baseReceiverName).toBe('rows');
    const step = chain?.steps[0];
    expect(step?.kind).toBe('index');
    return step?.kind === 'index' ? step.operand : undefined;
  }

  it.each([
    ['slot', 'n:p:2'],
    // A sign preserves a numeric literal but widens an identifier to number.
    ['-2', 'n:' + propertyToken('-2')],
    ['+2', 'n:p:2'],
    ['-slot', 'number'],
    ['+slot', 'number'],
    ['flag', 'boolean'],
    ['object', 'object'],
    ['list', 'object'],
    ['fn', 'object'],
    ['token', '<global>.symbol'],
    ['Box', 'object'],
    ['new Box()', 'object'],
    ['bool()', 'boolean'],
    ['numeric()', 'number'],
    ['Choice.First', '<enum>.Choice.First'],
  ])('captures the key supplied by %s', (expression, value) => {
    expect(operand(`return rows[${expression}].save();`)).toEqual({ kind: 'literal', value });
  });

  it.each(['mutable', 'later()', 'opaque()', 'external()', 'multiple()', '+flag'])(
    'leaves the key unknown for %s',
    (expression) => {
      expect(operand(`return rows[${expression}].save();`)).toBeUndefined();
    },
  );

  it('preserves the binding that shadows a module value', () => {
    expect(operand('const other = 1; return (() => rows[flag].save())();')).toEqual({
      kind: 'literal',
      value: 'boolean',
    });
    expect(operand('return ((flag: number) => rows[flag].save())(3);')).toEqual({
      kind: 'binding',
      value: 'flag',
    });
    expect(operand('return rows[key].save();')).toEqual({ kind: 'binding', value: 'key' });
  });
});
