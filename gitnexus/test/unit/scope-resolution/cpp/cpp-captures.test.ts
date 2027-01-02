/**
 * Unit tests for C++ scope query + captures orchestrator.
 *
 * Pins the capture-tag vocabulary + range shape for every construct
 * the scope-resolution pipeline reads. Runs against tree-sitter-cpp.
 */

import { readFileSync } from 'node:fs';
import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import Parser from 'tree-sitter';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../../src/core/tree-sitter/parser-loader.js';
import { createMethodExtractor } from '../../../../src/core/ingestion/method-extractors/generic.js';
import { cppMethodConfig } from '../../../../src/core/ingestion/method-extractors/configs/c-cpp.js';
import {
  canonicalArrayExtent,
  characterId,
  integerId,
  splitIntegerArgument,
  splitIntegerLiteral,
} from '../../../../src/core/ingestion/languages/cpp/integer-literal.js';
import { emitCppScopeCaptures } from '../../../../src/core/ingestion/languages/cpp/captures.js';
import { cppFactoryTypeArgument } from '../../../../src/core/ingestion/languages/cpp/ctad.js';
import {
  CPP_VALUE_ARGUMENT_PREFIX,
  cppStandardFactoryElement,
} from '../../../../src/core/ingestion/languages/cpp/interpret.js';
import { mentionsBaseParameter } from '../../../../src/core/ingestion/languages/cpp/template-parameters.js';
import { decodeReceiverChain } from '../../../../src/core/ingestion/utils/receiver-chain-codec.js';
import { cppIndexDeclarations } from '../../../../src/core/ingestion/languages/cpp/index-declarations.js';
import { cppProvider } from '../../../../src/core/ingestion/languages/c-cpp.js';
import {
  cppEnclosingTypeSegment,
  cppTypedefOwner,
} from '../../../../src/core/ingestion/class-extractors/configs/c-cpp.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import {
  clearFileLocalNames,
  isFileLocal,
} from '../../../../src/core/ingestion/languages/cpp/file-local-linkage.js';

function tagsFor(src: string, filePath = 'test.cpp'): string[][] {
  const matches = emitCppScopeCaptures(src, filePath);
  return matches.map((m) => Object.keys(m).sort());
}

function findMatch(src: string, predicate: (tags: string[]) => boolean, filePath = 'test.cpp') {
  const matches = emitCppScopeCaptures(src, filePath);
  return matches.find((m) => predicate(Object.keys(m)));
}

function allMatches(src: string, predicate: (tags: string[]) => boolean, filePath = 'test.cpp') {
  const matches = emitCppScopeCaptures(src, filePath);
  return matches.filter((m) => predicate(Object.keys(m)));
}

// ── Scopes ──────────────────────────────────────────────────────────────────

describe('C++ template parameter tokens', () => {
  it('skips subscripts in generic lambda template parameters before a trailing return', () => {
    for (const prefix of [
      '[]<int N = arr[0]>()',
      '[]<int N = arr[0]>(auto)',
      '[]<class U = Box<decltype(arr[0])>>()',
      '1 > []<int N = arr[i[0]]>()',
      '[]<int N = (arr[0] > 0)> [[nodiscard]] ()',
    ]) {
      const arg = `decltype(${prefix} -> T { return {}; })`;
      expect(mentionsBaseParameter(arg, 'T'), arg).toBe(true);
    }
    for (const expr of ['values<Box<int>>[i]->T', 'a > b[i]->T', 'p[i]()->T', 'x < y[i]->T']) {
      expect(mentionsBaseParameter(`decltype(${expr})`, 'T'), expr).toBe(false);
    }
  });

  it('finds trailing lambda return types across attributes, comparisons and shifts', () => {
    for (const prefix of [
      '[] [[nodiscard]] ()',
      '[] () [[deprecated("test")]]',
      '1 > []()',
      '0 not_eq []()',
      'mask and_eq []()',
      'mask or_eq []()',
      'mask xor_eq []()',
      '2 >> []()',
      'n > [value = 2]()',
    ]) {
      const argument = `decltype(${prefix} -> T { return {}; }())`;
      expect(mentionsBaseParameter(argument, 'T'), argument).toBe(true);
    }
    for (const expr of ['values<Target>[i]()->T', 'values<Box<Target>>[i]->T', 'p[i[j]]->T']) {
      expect(mentionsBaseParameter(`decltype(${expr})`, 'T'), expr).toBe(false);
    }
  });

  it('separates a lambda body after a comparison from braces in a later operand', () => {
    const member = 'values<Box<int>>[i]->T';
    for (const rest of [' + X{}', ' * X{}', ' && X{}', ' and X{}', ' == X{}', ' < X{}', ' > X{}']) {
      expect(mentionsBaseParameter(`decltype(${member}${rest})`, 'T'), rest).toBe(false);
    }
    expect(mentionsBaseParameter(`decltype(ok ? ${member} : X{})`, 'T')).toBe(false);
    for (const type of ['T', 'T* const', 'const T&', 'Box<T, (1 + 2)>', 'T requires (N > 1)']) {
      const argument = `decltype(1 > []() -> ${type} { return {}; }())`;
      expect(mentionsBaseParameter(argument, 'T'), type).toBe(true);
    }
  });

  it('recognizes a lambda after a unary operator without treating subscripts as captures', () => {
    for (const op of ['+', '-', '!', '~', '*', '&', 'not ', 'compl ', 'sizeof ']) {
      const argument = `decltype(${op}[]() -> T { return {}; }())`;
      expect(mentionsBaseParameter(argument, 'T'), argument).toBe(true);
    }
    expect(mentionsBaseParameter('decltype(++[]() -> T& { return n; }())', 'T')).toBe(true);
    expect(mentionsBaseParameter('decltype(ok and []() -> T { return {}; }())', 'T')).toBe(true);
    for (const expr of ['+items[0]()->T', '(*items)[0]->T', 'items<Target>[0]()->T', 'p++[0]->T']) {
      expect(mentionsBaseParameter(`decltype(${expr})`, 'T'), expr).toBe(false);
    }
  });

  it('separates trailing return types from arrow member names', () => {
    for (const lambda of [
      '[]() -> T { return {}; }',
      '[value = 1](int) mutable noexcept -> T { return {}; }',
      '[]<class U>(U) /* result */ -> T { return {}; }',
      '[]() -> T* { return nullptr; }',
      'arr[([]() -> T { return {}; }())]',
    ]) {
      expect(mentionsBaseParameter(`decltype(${lambda})`, 'T'), lambda).toBe(true);
    }
    for (const expr of [
      '[]() -> q::T { return {}; }',
      'p -> T',
      'get()->T',
      'items[0]->T',
      'items[0]()->T',
      'arr[items[0]()->T]',
      '[]() { return get()->T; }',
      '[]() { return p; }()->T',
    ]) {
      expect(mentionsBaseParameter(`decltype(${expr})`, 'T'), expr).toBe(false);
    }
  });

  it('keeps Unicode identifier continuations attached to value keywords', () => {
    for (const word of ['true', 'false', 'nullptr', 'sizeof', 'alignof', 'noexcept']) {
      expect(CPP_VALUE_ARGUMENT_PREFIX.test(word), word).toBe(true);
      expect(CPP_VALUE_ARGUMENT_PREFIX.test(word + '(x)'), word).toBe(true);
      for (const suffix of ['É', 'Ω', '\u0301', '𐐀']) {
        expect(CPP_VALUE_ARGUMENT_PREFIX.test(word + suffix), word + suffix).toBe(false);
      }
    }
  });

  it('matches whole Unicode identifiers, including non-ASCII parameter names', () => {
    for (const argument of ['éT', 'Tβ', 'T\u0301', '𐐀T', '1_éT', 'U"word"_éT']) {
      expect(mentionsBaseParameter(argument, 'T'), argument).toBe(false);
    }
    expect(mentionsBaseParameter('Box<τύπος*>', 'τύπος')).toBe(true);
    expect(mentionsBaseParameter('Box<q::τύπος>', 'τύπος')).toBe(false);
    expect(mentionsBaseParameter('Box<τύπος>', 'τύ')).toBe(false);
  });

  it('distinguishes qualified names and literals from actual uses', () => {
    for (const [argument, name] of [
      ['q::template T<int>', 'T'],
      ['q:: /* qualifier */ template T<int>', 'T'],
      ['p->template T<int>()', 'T'],
      ['sizeof(p->T)', 'T'],
      ['v.template T<int>()', 'T'],
      ["L'x'", 'L'],
      ["u8'x'", 'u8'],
      ["U'x'", 'U'],
      ["u'x'", 'u'],
      ['sizeof(u8"Cat")', 'u8'],
      ['sizeof(R"(Cat)")', 'R'],
      ['sizeof(R"(a" T)")', 'T'],
      ['sizeof(u8R"tag(text" T ) hello)tag")', 'T'],
      ['sizeof(LR"q(" // T)q")', 'T'],
      ['sizeof(R"q(" /* T)q")', 'T'],
      ["'x'_suffix", '_suffix'],
      ['1.e3', 'e3'],
      ['1.f', 'f'],
      ['0xA.p2', 'p2'],
      ["1'024u", 'u'],
    ]) {
      expect(mentionsBaseParameter(argument, name), argument).toBe(false);
      expect(mentionsBaseParameter(`Pair<${argument}, ${name}>`, name), argument).toBe(true);
    }
    expect(mentionsBaseParameter('q::template Box<T>', 'T')).toBe(true);
    expect(mentionsBaseParameter('p->template get<T>()', 'T')).toBe(true);
    expect(mentionsBaseParameter('sizeof(R"(a" T)") + sizeof(T)', 'T')).toBe(true);
    expect(mentionsBaseParameter('/* R"( */ T /* )" */', 'T')).toBe(true);
    expect(mentionsBaseParameter('sizeof(R"tag(" T)tag" R"(T)")', 'T')).toBe(false);
  });
});

describe('C++ enclosing type names', () => {
  it('keeps a member access apart from a scope separator', () => {
    const name = (text: string) => cppEnclosingTypeSegment(text, undefined, true);
    expect(name('Box<::X::value>')).toBe(name('Box<X::value>'));
    expect(name('Box<X.value>')).toBe(name('Box<X . value>'));
    expect(name('Box<X.value>')).not.toBe(name('Box<X::value>'));
    expect(name('Box<Ts...>')).toBe('Box<Ts...>');
  });
});

describe('C++ integer literal suffixes', () => {
  it('parses separated template arguments and preserves invalid or negative array bounds', () => {
    expect(splitIntegerArgument("-0xA'Bu")).toEqual({ digits: '0xAB', suffix: 'u' });
    expect(splitIntegerArgument("+0B1'00")).toEqual({ digits: '0B100', suffix: '' });
    expect(canonicalArrayExtent("0xa'b1")).toBe('2737');
    for (const text of [
      "0'b1",
      "-0'B10",
      "0b'100",
      "0x'A",
      "1''2",
      "1'",
      "4'u",
      '0b102',
      '08',
      '1lL',
    ]) {
      expect(splitIntegerArgument(text)).toBeUndefined();
      expect(canonicalArrayExtent(text)).toBe(text);
    }
    expect(canonicalArrayExtent('-4')).toBe('-4');
    expect(canonicalArrayExtent('+0x4')).toBe('4');
    expect(canonicalArrayExtent('true')).toBe('1');
  });

  it.each(["'x'", "L'x'", "u8'x'", "u'x'", "U'x'", String.raw`L'\x78'`])(
    'gives the array bound %s the value 120',
    (bound) => {
      expect(canonicalArrayExtent(bound)).toBe('120');
    },
  );

  it.each([
    ["'!'", '33'],
    ["' '", '32'],
    ["','", '44'],
  ])('normalizes %s as a character', (text, value) => {
    expect(characterId(text, false)).toBe(value);
    expect(characterId(text, true)).toBe(
      characterId(String.raw`'\x${Number(value).toString(16)}'`, true),
    );
  });

  it('applies unary minus after selecting the size literal type', () => {
    // [lex.icon] Non-decimal z can fall back to size_t. The deduced
    // argument keeps this type even when the result fits in int.
    expect(integerId('-0xffffffffffffffffz', true)).toBe(integerId('1uz', true));
    expect(integerId('-0x8000000000000000Z', true)).toBe(integerId('0x8000000000000000uz', true));
    expect(integerId('-0xffffffffffffffffz', false)).toBe('1');
    expect(integerId('-0x7fffffffffffffffz', true)).toBe(integerId('-9223372036854775807z', true));
    // This one wraps only when size_t is 32 bits.
    expect(integerId('-0xffffffffz', true)).not.toBe(integerId('1uz', true));
  });

  it.each(['lL', 'Ll', 'uLl', 'lLU', 'zZ', 'lz', 'zl', 'zuu', 'zz', 'uLz'])(
    'rejects %s',
    (suffix) => {
      expect(splitIntegerLiteral('1' + suffix)).toBeUndefined();
    },
  );
  it.each([
    'll',
    'LL',
    'ull',
    'LLU',
    'uL',
    'Lu',
    'z',
    'Z',
    'zu',
    'Zu',
    'UZ',
    'uZ',
    'Uz',
    'zU',
    'ZU',
    'uz',
  ])('preserves %s', (suffix) => {
    expect(splitIntegerLiteral('1' + suffix)).toEqual({ digits: '1', suffix });
  });
});

describe('emitCppScopeCaptures — scopes', () => {
  it('captures translation_unit as @scope.module', () => {
    const all = tagsFor('int x = 1;');
    expect(all.some((t) => t.includes('@scope.module'))).toBe(true);
  });

  it('captures class_specifier as @scope.class', () => {
    const all = tagsFor('class Foo { int x; };');
    expect(all.some((t) => t.includes('@scope.class'))).toBe(true);
  });

  it('captures struct_specifier as @scope.class', () => {
    const all = tagsFor('struct Point { int x; int y; };');
    expect(all.some((t) => t.includes('@scope.class'))).toBe(true);
  });

  it('captures namespace_definition as @scope.namespace', () => {
    const all = tagsFor('namespace foo { int x; }');
    expect(all.some((t) => t.includes('@scope.namespace'))).toBe(true);
  });

  it('captures function_definition as @scope.function', () => {
    const all = tagsFor('void foo() { }');
    expect(all.some((t) => t.includes('@scope.function'))).toBe(true);
  });

  it('captures lambda_expression as @scope.function', () => {
    const all = tagsFor('auto f = [](int x) { return x; };');
    expect(all.some((t) => t.includes('@scope.function'))).toBe(true);
  });

  it('captures block-level scopes (if, for, while, do, switch, case, try, catch)', () => {
    const src = `
      void f() {
        if (true) { }
        for (int i = 0; i < 10; i++) { }
        while (true) { }
        do { } while (false);
        switch (0) { case 0: break; }
        try { } catch (...) { }
      }
    `;
    const all = tagsFor(src);
    const blocks = all.filter((t) => t.includes('@scope.block'));
    expect(blocks.length).toBeGreaterThanOrEqual(6);
  });

  it('captures for_range_loop as @scope.block', () => {
    const src = `
      #include <vector>
      void f() {
        std::vector<int> v;
        for (auto& x : v) { }
      }
    `;
    const all = tagsFor(src);
    const blocks = all.filter((t) => t.includes('@scope.block'));
    expect(blocks.length).toBeGreaterThanOrEqual(1);
  });
});

// ── Declarations — classes / structs ────────────────────────────────────────

describe('emitCppScopeCaptures — class declarations', () => {
  it('captures named class with @declaration.class', () => {
    const m = findMatch('class Foo { int x; };', (t) => t.includes('@declaration.class'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('Foo');
  });

  it('captures named struct with @declaration.struct', () => {
    const m = findMatch('struct Point { int x; int y; };', (t) =>
      t.includes('@declaration.struct'),
    );
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('Point');
  });

  it('captures typedef anonymous struct with @declaration.struct (not typedef)', () => {
    const src = 'typedef struct { int x; int y; } Point;';
    const m = findMatch(src, (t) => t.includes('@declaration.struct'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('Point');

    const typedefs = allMatches(src, (t) => t.includes('@declaration.typedef'));
    expect(typedefs).toHaveLength(0);
  });

  it('captures template class with @declaration.class', () => {
    const m = findMatch('template <typename T> class Container { T val; };', (t) =>
      t.includes('@declaration.class'),
    );
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('Container');
  });
});

// ── Declarations — namespaces ───────────────────────────────────────────────

describe('emitCppScopeCaptures — namespace declarations', () => {
  it('captures named namespace with @declaration.namespace', () => {
    const m = findMatch('namespace foo { int x; }', (t) => t.includes('@declaration.namespace'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('foo');
  });

  it('anonymous namespace has no @declaration.namespace (only @scope.namespace)', () => {
    const matches = allMatches('namespace { int x; }', (t) => t.includes('@declaration.namespace'));
    // Anonymous namespace should NOT produce a @declaration.namespace
    expect(matches.length).toBe(0);
  });
});

// ── Declarations — functions / methods ──────────────────────────────────────

describe('emitCppScopeCaptures — function declarations', () => {
  it('captures function definition with @declaration.function', () => {
    const m = findMatch('void foo() {}', (t) => t.includes('@declaration.function'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('foo');
  });

  it('captures function with pointer return as @declaration.function', () => {
    const m = findMatch('int* create() {}', (t) => t.includes('@declaration.function'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('create');
  });

  it('captures out-of-class method (qualified_identifier) as @declaration.method', () => {
    const m = findMatch('void Foo::bar() {}', (t) => t.includes('@declaration.method'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('bar');
  });

  it('captures destructor as @declaration.method', () => {
    const m = findMatch('void Foo::~Foo() {}', (t) => t.includes('@declaration.method'));
    expect(m).toBeDefined();
    // destructor_name includes the ~
    expect(m!['@declaration.name'].text).toContain('~');
  });

  it('captures inline method (field_identifier) as @declaration.method', () => {
    const src = 'class Foo { void bar() {} };';
    const m = findMatch(src, (t) => t.includes('@declaration.method'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('bar');
  });

  it('captures function prototype as @declaration.function', () => {
    const m = findMatch('void foo();', (t) => t.includes('@declaration.function'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('foo');
  });

  it('captures template function as @declaration.function', () => {
    const m = findMatch('template <typename T> void foo(T x) {}', (t) =>
      t.includes('@declaration.function'),
    );
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('foo');
  });

  it.each([
    ['lvalue ref definition', 'int& slot() { return g; }', 'slot'],
    ['const ref definition', 'const int& peek() { return g; }', 'peek'],
    ['rvalue ref definition', 'int&& take() { return 1; }', 'take'],
    ['lvalue ref prototype', 'int& slot();', 'slot'],
    ['deleted ref declaration', 'int& gone() = delete;', 'gone'],
    ['pointer ref definition', 'int*& cell() { return p; }', 'cell'],
    ['pointer ref prototype', 'int*& cell();', 'cell'],
  ])(
    'captures free function with reference return (%s) as @declaration.function',
    (_label, src, name) => {
      const m = findMatch(src, (t) => t.includes('@declaration.function'));
      expect(m).toBeDefined();
      expect(m!['@declaration.name'].text).toBe(name);
    },
  );

  it.each([
    ['free ref definition', 'User& getUser() { static User u; return u; }', 'getUser'],
    ['free const ref definition', 'const User& getUser() { static User u; return u; }', 'getUser'],
    ['free ref prototype', 'User& getUser();', 'getUser'],
    ['inline method ref definition', 'class Foo { User& getUser() { return u; } };', 'getUser'],
    ['inline method ref prototype', 'class Foo { User& getUser(); };', 'getUser'],
  ])('captures %s return type binding', (_label, src, name) => {
    const m = findMatch(
      src,
      (t) => t.includes('@type-binding.return') && t.includes('@type-binding.name'),
    );
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe(name);
    expect(m!['@type-binding.type'].text).toBe('User');
  });

  it.each([
    'const Alias *pointer(), value(), &reference();',
    'struct Factory { const Alias value(), &reference(), *pointer(); };',
  ])('uses the matching return declarator in %s', (src) => {
    const returns = allMatches(src, (tags) => tags.includes('@type-binding.return'));
    expect(
      Object.fromEntries(
        returns.map((m) => [
          m['@type-binding.name'].text,
          m['@type-binding.declared-spelling']?.text,
        ]),
      ),
    ).toEqual({ pointer: 'const Alias*', value: 'const Alias', reference: 'const Alias' });
  });
});

// ── Declarations — fields ───────────────────────────────────────────────────

describe('emitCppScopeCaptures — field declarations', () => {
  it('captures plain field', () => {
    const m = findMatch('class Foo { int val; };', (t) => t.includes('@declaration.field'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('val');
  });

  it('captures pointer field', () => {
    const m = findMatch('class Foo { int* ptr; };', (t) => t.includes('@declaration.field'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('ptr');
  });

  it('captures reference field', () => {
    const m = findMatch('class Foo { int& ref; };', (t) => t.includes('@declaration.field'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('ref');
  });
});

// ── Declarations — variables ────────────────────────────────────────────────

describe('emitCppScopeCaptures — variable declarations', () => {
  it('captures variable with initializer', () => {
    const m = findMatch('int x = 42;', (t) => t.includes('@declaration.variable'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('x');
  });

  it('captures all names in mixed initialized and uninitialized declarations', () => {
    const matches = allMatches('void f() { int a = 1, b, *p, c = 3, d; }', (t) =>
      t.includes('@declaration.variable'),
    );
    const names = matches.map((m) => m['@declaration.name'].text).sort();
    expect(names).toEqual(['a', 'b', 'c', 'd', 'p']);
  });

  it('captures qualified-type multi-declarator variables', () => {
    const src = 'namespace data { struct Pair {}; } void f() { data::Pair a, b; }';
    const matches = allMatches(src, (t) => t.includes('@declaration.variable'));
    const names = matches.map((m) => m['@declaration.name'].text).sort();
    expect(names).toEqual(['a', 'b']);
  });
});

// ── Declarations — enums ────────────────────────────────────────────────────

describe('emitCppScopeCaptures — enum declarations', () => {
  it('captures enum with @declaration.enum', () => {
    const m = findMatch('enum Color { Red, Green, Blue };', (t) => t.includes('@declaration.enum'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('Color');
  });

  it('captures enum constants with @declaration.const', () => {
    const matches = allMatches('enum Color { Red, Green, Blue };', (t) =>
      t.includes('@declaration.const'),
    );
    expect(matches.length).toBe(3);
    const names = matches.map((m) => m['@declaration.name'].text).sort();
    expect(names).toEqual(['Blue', 'Green', 'Red']);
  });

  it('captures typedef anonymous enum with @declaration.enum (not typedef)', () => {
    const src = 'typedef enum { Red, Green, Blue } Color;';
    const m = findMatch(src, (t) => t.includes('@declaration.enum'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('Color');

    const typedefs = allMatches(src, (t) => t.includes('@declaration.typedef'));
    expect(typedefs).toHaveLength(0);
  });
});

// ── Declarations — typedef / alias ──────────────────────────────────────────

describe('emitCppScopeCaptures — typedef/alias declarations', () => {
  it.each(['struct', 'class', 'union'])(
    'captures the %s tag once and uses its name as the alias target',
    (kind) => {
      const src = `typedef ${kind} Record { int field; } Handle;`;
      const declarations = allMatches(src, (tags) => tags.includes('@declaration.' + kind));
      const aliases = allMatches(src, (tags) => tags.includes('@declaration.typedef'));
      expect(declarations.map((m) => m['@declaration.name'].text)).toEqual(['Record']);
      expect(aliases).toMatchObject([
        {
          '@declaration.name': { text: 'Handle' },
          '@declaration.field-type': { text: 'Record' },
        },
      ]);
    },
  );

  it('uses an inline enum tag as the type of each typedef declarator', () => {
    const file = extractParsedFile(
      cppProvider,
      'typedef enum Color { Red } *ColorPtr, Shade, &ColorRef;',
      'color.cpp',
    );
    const enums = file?.localDefs.filter((def) => def.type === 'Enum');
    expect(enums?.map((def) => def.qualifiedName)).toEqual(['Color']);
    const aliases = file?.localDefs.filter((def) => def.type === 'Typedef');
    expect(aliases?.map((def) => [def.qualifiedName, def.declaredType])).toEqual([
      ['ColorPtr', 'Color*'],
      ['Shade', 'Color'],
      ['ColorRef', 'Color&'],
    ]);
  });

  it('uses the first direct typedef name for an anonymous enum', () => {
    const src = 'typedef enum { Blue } *Ptr, Hue, Alias, &Ref;';
    const file = extractParsedFile(cppProvider, src, 'hue.cpp');
    const enums = file?.localDefs.filter((def) => def.type === 'Enum');
    expect(enums?.map((def) => def.qualifiedName)).toEqual(['Hue']);
    const aliases = file?.localDefs.filter((def) => def.type === 'Typedef');
    expect(aliases?.map((def) => [def.qualifiedName, def.declaredType])).toEqual([
      ['Ptr', 'Hue*'],
      ['Alias', 'Hue'],
      ['Ref', 'Hue&'],
    ]);
  });

  it('keeps union template parameters and partial specialization arguments', () => {
    const source = `
      template<class T> union Payload { T value; };
      template<class T> union Payload<T*> { T* pointer; };
    `;
    const file = extractParsedFile(cppProvider, source, 'payload.cpp');
    const unions = file?.localDefs.filter((def) => def.type === 'Union');
    expect(unions).toHaveLength(2);
    expect(unions?.map((def) => def.typeParameters?.map((param) => param.name))).toEqual([
      ['T'],
      ['T'],
    ]);
    expect(unions?.map((def) => def.templateArguments)).toEqual([undefined, ['T*']]);
  });

  it('distinguishes lvalue and rvalue references in typedef declarations', () => {
    const source = 'struct X {}; typedef X& Left; typedef X&& Right;';
    const file = extractParsedFile(cppProvider, source, 'refs.cpp');
    const aliases = file?.localDefs.filter((def) => def.type === 'Typedef');
    expect(aliases?.map((def) => def.declaredType)).toEqual(['X&', 'X&&']);
  });

  it('shares one owner scan across wrappers and isolates node IDs by tree', () => {
    const parser = new Parser();
    const grammar = getLanguageGrammar(SupportedLanguages.CPlusPlus);
    if (!grammar) throw new Error('C++ grammar unavailable');
    parser.setLanguage(grammar);
    for (const owner of ['Alpha', 'Beta']) {
      const tree = parser.parse(`typedef struct { int x; } *P, ${owner}, Other;`);
      const [declaration] = tree.rootNode.descendantsOfType('type_definition');
      const specifier = declaration.childForFieldName('type');
      if (!specifier) throw new Error('Missing typedef specifier');
      const children = declaration.namedChildren;
      let scans = 0;
      Object.defineProperty(declaration, 'namedChildren', {
        get() {
          scans++;
          return children;
        },
      });
      for (let i = 0; i < 3; i++) {
        // Separate JS wrappers can refer to a single native node.
        const wrapper = Object.create(specifier, {
          id: { value: 1 },
          tree: { value: tree },
          parent: { value: declaration },
          type: { value: specifier.type },
          childForFieldName: { value: specifier.childForFieldName.bind(specifier) },
        });
        expect(cppTypedefOwner(wrapper)?.text).toBe(owner);
      }
      expect(scans).toBe(1);
    }
  });

  it('keeps each declarator layer in order, including function and array pointers', () => {
    const source = `
      struct Item {};
      typedef const Item **P, *&R, *const& Stable, *volatile *const Q, ***Triple, *&&Move;
      typedef Item * const * volatile * const & Deep;
      typedef Item (*Factory)();
      typedef Item (*Array)[3];
      typedef Item (*const Create)(int), (&Make)(long);
    `;
    const file = extractParsedFile(cppProvider, source, 'layers.cpp');
    const aliases = file?.localDefs.filter((def) => def.type === 'Typedef');
    expect(aliases?.map((def) => [def.qualifiedName, def.declaredType])).toEqual([
      ['P', 'const Item**'],
      ['R', 'const Item*&'],
      ['Stable', 'const Item* const&'],
      ['Q', 'const Item* volatile* const'],
      ['Triple', 'const Item***'],
      ['Move', 'const Item*&&'],
      ['Deep', 'Item* const* volatile* const&'],
      ['Factory', 'Item (*)()'],
      ['Array', 'Item (*)[3]'],
      ['Create', 'Item (*const)(int)'],
      ['Make', 'Item (&)(long)'],
    ]);
  });

  it('keeps the shared base and the individual pointer qualifiers in typedef lists', () => {
    const source = `
      struct Value {};
      typedef Value *const Ptr, *volatile V, *volatile const Both, Plain;
      typedef const Value *Pointer, Locked, &Ref, *const Fixed;
      typedef Value volatile Another, *const Also;
    `;
    const file = extractParsedFile(cppProvider, source, 'qualifiers.cpp');
    const aliases = file?.localDefs.filter((def) => def.type === 'Typedef');
    expect(aliases?.map((def) => [def.qualifiedName, def.declaredType])).toEqual([
      ['Ptr', 'Value* const'],
      ['V', 'Value* volatile'],
      ['Both', 'Value* const volatile'],
      ['Plain', 'Value'],
      ['Pointer', 'const Value*'],
      ['Locked', 'const Value'],
      ['Ref', 'const Value&'],
      ['Fixed', 'const Value* const'],
      ['Another', 'volatile Value'],
      ['Also', 'volatile Value* const'],
    ]);
  });

  it('gives an unnamed typedef union one concrete owner without using its body as a target', () => {
    const src = 'typedef union { int field; } Handle;';
    const file = extractParsedFile(cppProvider, src, 'unnamed.cpp');
    const unions = file?.localDefs.filter((def) => def.type === 'Union');
    expect(unions?.map((def) => def.qualifiedName)).toEqual(['Handle']);
    expect(file?.localDefs.filter((def) => def.type === 'Typedef')).toEqual([]);
    expect(file?.scopes.find((scope) => scope.kind === 'Class')?.ownedDefs).toContainEqual(
      expect.objectContaining({ type: 'Union', qualifiedName: 'Handle' }),
    );
  });

  it.each(['struct', 'union'])('uses the first direct %s name for a list of typedefs', (kind) => {
    const src = `typedef ${kind} { int field; } *Ptr, Handle, Alias, &Ref;`;
    const defs = allMatches(src, (tags) => tags.includes(`@declaration.${kind}`));
    expect(defs.map((def) => def['@declaration.name'].text)).toEqual(['Handle']);
    const aliases = allMatches(src, (tags) => tags.includes('@declaration.typedef'));
    expect(
      aliases.map((m) => [m['@declaration.name'].text, m['@declaration.field-type']?.text]),
    ).toEqual([
      ['Ptr', 'Handle*'],
      ['Alias', 'Handle'],
      ['Ref', 'Handle&'],
    ]);
  });

  it('captures typedef as @declaration.typedef', () => {
    const m = findMatch('typedef int MyInt;', (t) => t.includes('@declaration.typedef'));
    expect(m).toMatchObject({
      '@declaration.name': { text: 'MyInt' },
      '@declaration.field-type': { text: 'int' },
    });
  });

  it('captures using alias as @declaration.typedef', () => {
    const m = findMatch('using MyInt = int;', (t) => t.includes('@declaration.typedef'));
    expect(m).toMatchObject({
      '@declaration.name': { text: 'MyInt' },
      '@declaration.field-type': { text: 'int' },
    });
  });

  it('captures the class target of a type alias', () => {
    const alias = findMatch('using Alias = Impl;', (t) => t.includes('@declaration.typedef'));
    const named = findMatch('typedef Impl T;', (t) => t.includes('@declaration.typedef'));
    expect(alias).toMatchObject({ '@declaration.field-type': { text: 'Impl' } });
    expect(named).toMatchObject({ '@declaration.field-type': { text: 'Impl' } });
  });
});

// ── Declarations — macros ───────────────────────────────────────────────────

describe('emitCppScopeCaptures — macro declarations', () => {
  it('captures #define as @declaration.macro', () => {
    const m = findMatch('#define MAX 100', (t) => t.includes('@declaration.macro'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('MAX');
  });

  it('captures #define function as @declaration.macro', () => {
    const m = findMatch('#define ADD(a,b) ((a)+(b))', (t) => t.includes('@declaration.macro'));
    expect(m).toBeDefined();
    expect(m!['@declaration.name'].text).toBe('ADD');
  });
});

// ── Imports ─────────────────────────────────────────────────────────────────

describe('emitCppScopeCaptures — imports', () => {
  it('captures #include local as wildcard import', () => {
    const m = findMatch('#include "foo.h"', (t) => t.includes('@import.source'));
    expect(m).toBeDefined();
    expect(m!['@import.source'].text).toBe('foo.h');
    expect(m!['@import.kind'].text).toBe('wildcard');
    expect(m!['@import.system']).toBeUndefined();
  });

  it('captures #include system with system marker', () => {
    const m = findMatch('#include <iostream>', (t) => t.includes('@import.source'));
    expect(m).toBeDefined();
    expect(m!['@import.source'].text).toBe('iostream');
    expect(m!['@import.system']).toBeDefined();
  });

  it('captures using namespace as wildcard import', () => {
    const m = findMatch('using namespace std;', (t) => t.includes('@import.using-namespace'));
    expect(m).toBeDefined();
    expect(m!['@import.source'].text).toBe('std');
    expect(m!['@import.kind'].text).toBe('wildcard');
  });

  it('captures using declaration as named import', () => {
    const m = findMatch('using std::vector;', (t) => t.includes('@import.name'));
    expect(m).toBeDefined();
    expect(m!['@import.source'].text).toBe('std');
    expect(m!['@import.name'].text).toBe('vector');
    expect(m!['@import.kind'].text).toBe('named');
  });
});

// ── References ──────────────────────────────────────────────────────────────

describe('emitCppScopeCaptures — references', () => {
  it('captures free call', () => {
    const src = 'void f() { foo(); }';
    const m = findMatch(src, (t) => t.includes('@reference.call.free'));
    expect(m).toBeDefined();
    expect(m!['@reference.name'].text).toBe('foo');
  });

  it('captures member call (obj.method())', () => {
    const src = 'void f() { obj.method(); }';
    const m = findMatch(src, (t) => t.includes('@reference.call.member'));
    expect(m).toBeDefined();
    expect(m!['@reference.name'].text).toBe('method');
  });

  it('captures member call (ptr->method())', () => {
    const src = 'void f() { ptr->method(); }';
    const m = findMatch(src, (t) => t.includes('@reference.call.member'));
    expect(m).toBeDefined();
    expect(m!['@reference.name'].text).toBe('method');
  });

  it('keeps the object separate from an explicit member qualifier', () => {
    const src = 'void f() { ptr->Key::run(); obj.Box::Key::run(); }';
    const calls = allMatches(src, (tags) => tags.includes('@reference.call.member'));
    expect(calls).toMatchObject([
      {
        '@reference.receiver': { text: 'ptr' },
        '@reference.qualified-name': { text: 'Key::run' },
        '@reference.name': { text: 'run' },
      },
      {
        '@reference.receiver': { text: 'obj' },
        '@reference.qualified-name': { text: 'Box::Key::run' },
        '@reference.name': { text: 'run' },
      },
    ]);
  });

  it('captures qualified call (Namespace::func())', () => {
    const src = 'void f() { Foo::bar(); }';
    const m = findMatch(src, (t) => t.includes('@reference.call.qualified'));
    expect(m).toBeDefined();
    expect(m!['@reference.name'].text).toBe('bar');
  });

  it('keeps the receiver leaf and full path of a nested qualified call', () => {
    const src = 'void f() { api::Alias::run(); }';
    const call = findMatch(src, (tags) => tags.includes('@reference.call.qualified'));
    expect(call).toMatchObject({
      '@reference.qualified-name': { text: 'api::Alias::run' },
      '@reference.receiver': { text: 'Alias' },
      '@reference.name': { text: 'run' },
    });
  });

  it('captures field read', () => {
    const src = 'void f() { int x = obj.val; }';
    const m = findMatch(src, (t) => t.includes('@reference.read'));
    expect(m).toBeDefined();
    expect(m!['@reference.name'].text).toBe('val');
  });

  it('captures field write', () => {
    const src = 'void f() { obj.val = 42; }';
    const m = findMatch(src, (t) => t.includes('@reference.write'));
    expect(m).toBeDefined();
    expect(m!['@reference.name'].text).toBe('val');
  });
});

describe('emitCppScopeCaptures — explicit member template arguments', () => {
  const memberCalls = (src: string) =>
    allMatches(src, (tags) => tags.includes('@reference.call.member')).map(
      (match) => match['@reference.name'].text,
    );

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['a chain that is called', 'void f(B b) { b.add<A>().get<int>(); }', ['add', 'get']],
    ['an operand of decltype', 'void f(B b) { decltype(b.add<A>().get<int>()) x; }', []],
    ['an operand of noexcept', 'void f(B b) { bool x = noexcept(b.add<A>().get<int>()); }', []],
    [
      'an operand next to a call',
      'void f(B b) { use(sizeof(b.add<A>()), b.get<int>()); }',
      ['get'],
    ],
    [
      'a lambda body inside an operand',
      'void f(B b) { bool x = noexcept(b.add<A>([&] { b.get<int>(); })); }',
      ['get'],
    ],
  ])('handles %s', (_, src, expected) => {
    expect(memberCalls(src).sort()).toEqual(expected);
  });

  it('climbs the ancestors of a long chain once, not once per call', () => {
    const { SyntaxNode } = Parser as unknown as { SyntaxNode: { prototype: Parser.SyntaxNode } };
    const parent = vi.spyOn(SyntaxNode.prototype, 'parent', 'get');
    const lookups = (length: number) => {
      parent.mockClear();
      expect(memberCalls(`void f(B b) { b${'.add<A>()'.repeat(length)}; }`)).toHaveLength(length);
      return parent.mock.calls.length;
    };
    expect(lookups(80)).toBeLessThan(lookups(40) * 2.5);
  });
});

// ── Type bindings ───────────────────────────────────────────────────────────

describe('emitCppScopeCaptures — type bindings', () => {
  it('captures parameter type binding', () => {
    const src = 'void foo(int x) {}';
    const m = findMatch(src, (t) => t.includes('@type-binding.parameter'));
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe('x');
  });

  it('keeps function pointer and reference parameter names without binding the return type', () => {
    const source = 'void use(int (*fp)(), int (&ref)(), int (*fallback)() = nullptr) {}';
    const file = extractParsedFile(cppProvider, source, 'callbacks.cpp');
    const fn = file?.scopes.find((scope) => scope.kind === 'Function');
    expect(fn?.nameClaims?.map((claim) => claim.name)).toEqual(['fp', 'ref', 'fallback']);
    expect(fn?.typeBindings.size).toBe(0);
  });

  it.each([
    ['Bare& local = source', 'Bare'],
    ['api::Handle& local{source}', 'api::Handle'],
    ['Fixed<1>&& local = make()', 'Fixed<1>'],
  ])('keeps the declared reference type in %s', (declaration, type) => {
    const src = `void use() { ${declaration}; }`;
    expect(findMatch(src, (tags) => tags.includes('@type-binding.annotation'))).toMatchObject({
      '@type-binding.name': { text: 'local' },
      '@type-binding.type': { text: type },
    });
  });

  it('captures variable type binding', () => {
    const src = 'int x = 42;';
    const m = findMatch(src, (t) => t.includes('@type-binding.assignment'));
    expect(m).toBeDefined();
    expect(m!['@type-binding.name'].text).toBe('x');
  });
});

// ── Arity enrichment ────────────────────────────────────────────────────────

describe('emitCppScopeCaptures — arity enrichment', () => {
  it('enriches function declaration with parameter count', () => {
    const m = findMatch('void foo(int x, int y) {}', (t) =>
      t.includes('@declaration.parameter-count'),
    );
    expect(m).toBeDefined();
    expect(m!['@declaration.parameter-count'].text).toBe('2');
  });

  it('enriches zero-parameter function', () => {
    const m = findMatch('void foo() {}', (t) => t.includes('@declaration.parameter-count'));
    expect(m).toBeDefined();
    expect(m!['@declaration.parameter-count'].text).toBe('0');
  });

  it('detects default parameters (required < total)', () => {
    const m = findMatch('void foo(int x, int y = 5) {}', (t) =>
      t.includes('@declaration.required-parameter-count'),
    );
    expect(m).toBeDefined();
    expect(m!['@declaration.required-parameter-count'].text).toBe('1');
    expect(m!['@declaration.parameter-count'].text).toBe('2');
  });

  it('tags deleted declarations but not defaulted declarations', () => {
    const deleted = findMatch('void foo(int) = delete;', (tags) =>
      tags.includes('@declaration.is-deleted'),
    );
    const defaulted = emitCppScopeCaptures('struct S { S() = default; };', 'test.cpp').find(
      (match) => Object.values(match).some((capture) => capture.text.includes('= default')),
    );

    expect(deleted?.['@declaration.is-deleted'].text).toBe('true');
    expect(defaulted).toBeDefined();
    expect(defaulted?.['@declaration.is-deleted']).toBeUndefined();
  });

  it('tags deleted free operators', () => {
    const deleted = findMatch(
      'struct S {}; bool operator==(const S&, const S&) = delete;',
      (tags) => tags.includes('@declaration.is-deleted'),
    );

    expect(deleted?.['@declaration.name'].text).toBe('operator==');
    expect(deleted?.['@declaration.is-deleted'].text).toBe('true');
  });

  it('tags deleted pointer-return free functions', () => {
    const deleted = findMatch('int* lookup(int) = delete;', (tags) =>
      tags.includes('@declaration.is-deleted'),
    );

    expect(deleted?.['@declaration.name'].text).toBe('lookup');
    expect(deleted?.['@declaration.is-deleted'].text).toBe('true');
  });

  it('does not borrow a deleted initializer from another declarator', () => {
    const declarations = allMatches('void f(int), g = delete(new int);', (tags) =>
      tags.includes('@declaration.function'),
    );
    const f = declarations.find((match) => match['@declaration.name']?.text === 'f');

    expect(f).toBeDefined();
    expect(f?.['@declaration.is-deleted']).toBeUndefined();
  });

  it('preserves deleted-callable metadata in parsed local definitions', () => {
    const parsed = extractParsedFile(
      cppProvider,
      `
        void choose(int) = delete;
        struct S {
          S() = default;
          void touch(double) = delete;
        };
      `,
      'test.cpp',
    );

    const choose = parsed?.localDefs.find((def) => def.qualifiedName === 'choose');
    const touch = parsed?.localDefs.find((def) => def.qualifiedName === 'touch');
    const constructor = parsed?.localDefs.find(
      (def) => def.type === 'Constructor' && def.qualifiedName === 'S',
    );

    expect(choose?.isDeleted).toBe(true);
    expect(touch?.isDeleted).toBe(true);
    expect(constructor?.isDeleted).not.toBe(true);
  });

  it('enriches call reference with arity', () => {
    const src = 'void f() { foo(1, 2, 3); }';
    const m = findMatch(src, (t) => t.includes('@reference.arity'));
    expect(m).toBeDefined();
    expect(m!['@reference.arity'].text).toBe('3');
  });
});

// ── Static / anonymous namespace detection ──────────────────────────────────

describe('emitCppScopeCaptures — file-local linkage', () => {
  beforeEach(() => {
    clearFileLocalNames();
  });

  it('detects static function as file-local', () => {
    emitCppScopeCaptures('static void helper() {}', 'test.cpp');
    expect(isFileLocal('test.cpp', 'helper')).toBe(true);
  });

  it('does not mark non-static function as file-local', () => {
    emitCppScopeCaptures('void helper() {}', 'test.cpp');
    expect(isFileLocal('test.cpp', 'helper')).toBe(false);
  });

  it('detects function in anonymous namespace as file-local', () => {
    emitCppScopeCaptures('namespace { void helper() {} }', 'test.cpp');
    expect(isFileLocal('test.cpp', 'helper')).toBe(true);
  });

  it('does not mark function in named namespace as file-local', () => {
    emitCppScopeCaptures('namespace foo { void helper() {} }', 'test.cpp');
    expect(isFileLocal('test.cpp', 'helper')).toBe(false);
  });
});

describe('emitCppScopeCaptures — callable-flow passing modes (#2522 review, M5)', () => {
  function modesFor(src: string): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = {};
    for (const m of emitCppScopeCaptures(src, 'modes.cpp')) {
      const binding = m['@callable-flow.binding']?.text;
      if (m['@callable-flow.formal'] === undefined || binding === undefined) continue;
      out[`${m['@callable-flow.owner']?.text}.${binding}`] = m['@callable-flow.passing-mode']?.text;
    }
    return out;
  }

  it('classifies by the outermost declarator chain, never nested parameter lists', () => {
    const modes = modesFor(
      [
        'void reg(void (*cb)(int& out)) {}',
        'void take(int& v) {}',
        'void raw(int* p) {}',
        'void val(int v) {}',
        'void refptr(void (*&cb)(int)) {}',
      ].join('\n'),
    );
    expect(modes).toMatchObject({
      // by-value pointer copy — the nested `int&` must not make it an alias
      'reg.cb': 'pointer',
      'take.v': 'reference',
      'raw.p': 'pointer',
      'val.v': 'value',
      // reference-to-pointer IS an alias
      'refptr.cb': 'reference',
    });
  });
});

/**
 * `TypeRef.declaredSpelling` for a C++ pointer parameter.
 *
 * tree-sitter-cpp hangs the `*` on the DECLARATOR, so `@type-binding.type` is a
 * bare `User` and the binding records `User` — indistinguishable from a class
 * the source subscripted through `operator[]`. The receiver-chain fold declines
 * an index step without container evidence, so `repos[0].save()` depends
 * entirely on the spelling being reconstructed here.
 */
describe('C++ pointer parameter — declared spelling', () => {
  it('checks floating subscripts through assignments while respecting a shadowing block', () => {
    const source = `struct Item { int save(); };
      struct Local { Item operator[](double); };
      void check(Item a[4], int& value) {
        value = a[1.5].save();
        value += 2 * a[1.5].save();
        value = a[1].save();
        { Local a; value = a[1.5].save(); }
      }`;
    const byLine = new Map();
    for (const match of emitCppScopeCaptures(source, 'assignment.cpp')) {
      const name = match['@reference.name'];
      if (name?.text !== 'save') continue;
      const first = decodeReceiverChain(match['@reference.receiver-chain']?.text)?.steps[0];
      if (first?.kind === 'index') byLine.set(name.range.startLine, first.operand);
    }
    expect([...byLine.values()]).toEqual([
      { kind: 'rejected' },
      { kind: 'rejected' },
      { kind: 'literal', value: 'int' },
      { kind: 'literal', value: 'double' },
    ]);
  });

  function bindingsFor(src: string): Record<string, { raw: string; spelling: string | undefined }> {
    const parsed = extractParsedFile(cppProvider, src, 'test.cpp');
    const out: Record<string, { raw: string; spelling: string | undefined }> = {};
    for (const scope of parsed?.scopes ?? []) {
      for (const [name, ref] of scope.typeBindings) {
        out[name] = { raw: ref.rawName, spelling: ref.declaredSpelling };
      }
    }
    return out;
  }

  it('reconstructs `User*` for a pointer parameter and leaves a value parameter alone', () => {
    expect(bindingsFor('struct User {};\nvoid f(User* repos, User one) {}\n')).toMatchObject({
      repos: { raw: 'User', spelling: 'User*' },
      // Nothing was normalized away, so there is no spelling to keep — and an
      // index step on it correctly finds no container evidence.
      one: { raw: 'User', spelling: undefined },
    });
  });

  it('reconstructs the same spelling regardless of where the star is written', () => {
    expect(bindingsFor('struct User {};\nvoid f(User *repos) {}\n')).toMatchObject({
      repos: { raw: 'User', spelling: 'User*' },
    });
  });

  it('keeps cv-qualifiers for member subscripts on objects and references', () => {
    expect(
      bindingsFor('struct Index {}; void f(const Index& a, Index const b, volatile Index& c) {}'),
    ).toMatchObject({
      a: { raw: 'Index', spelling: 'const Index' },
      b: { raw: 'Index', spelling: 'const Index' },
      c: { raw: 'Index', spelling: 'volatile Index' },
    });
  });

  it('preserves cv qualifiers on qualified types without changing their lookup names', () => {
    const bindings = bindingsFor(`
      namespace ns { struct Index {}; }
      struct Record { const ns::Index field; };
      void f(const ns::Index& a, ns::Index const b, volatile ns::Index& c, ns::Index d) {
        const ns::Index item;
      }
    `);
    expect(bindings).toMatchObject({
      a: { raw: 'ns::Index', spelling: 'const ns::Index' },
      b: { raw: 'ns::Index', spelling: 'const ns::Index' },
      c: { raw: 'ns::Index', spelling: 'volatile ns::Index' },
      d: { raw: 'ns::Index', spelling: undefined },
      field: { raw: 'ns::Index', spelling: 'const ns::Index' },
      item: { raw: 'ns::Index', spelling: 'const ns::Index' },
    });
  });

  it('binds pointers and references to written template specializations', () => {
    expect(
      bindingsFor(`
        template<class> struct Box {};
        extern Box<int>& ref;
        extern const Box<float>&& named;
        Box<int>* ptr;
        const Box<long>* initialized = nullptr;
      `),
    ).toMatchObject({
      ref: { raw: 'Box<int>', spelling: undefined },
      named: { raw: 'Box<float>', spelling: 'const Box<float>' },
      ptr: { raw: 'Box<int>', spelling: 'Box<int>*' },
      initialized: { raw: 'Box<long>', spelling: 'const Box<long>*' },
    });
  });

  it('keeps pointer layers on initialized locals, fields and template spellings', () => {
    expect(
      bindingsFor(`
        struct Item {};
        template<class> using Fixed = Item;
        struct Holder { Item* field; };
        void f(Fixed<Item*>* pointer, Fixed<Item*> value) {
          const Item* local = nullptr;
        }
      `),
    ).toMatchObject({
      field: { raw: 'Item', spelling: 'Item*' },
      local: { raw: 'Item', spelling: 'const Item*' },
      pointer: { raw: 'Fixed<Item*>', spelling: 'Fixed<Item*>*' },
      value: { raw: 'Fixed<Item*>', spelling: undefined },
    });
  });

  it('preserves pointee constness and keeps references and indirect declarators distinct', () => {
    // The pointer map uses the same qualification that g++ reports for decltype(ro).
    const bindings = bindingsFor(
      'struct User {};\nvoid f(User** grid, const User* const* view, User& one, const User* ro, User (*fn)(int)) {}\n',
    );
    expect(bindings).toMatchObject({
      grid: { raw: 'User', spelling: 'User**' },
      view: { raw: 'User', spelling: 'const User* const*' },
      one: { spelling: undefined },
      ro: { raw: 'User', spelling: 'const User*' },
    });
    expect(bindings).not.toHaveProperty('fn');
  });
});

describe('C++ factory template arguments', () => {
  it.each(['constWidget', 'volatileItem', 'constÉ', 'βconst', 'volatileΩ', 'const Widget'])(
    'retains the source spelling of %s in a dependent result',
    (spelling) => {
      const file = extractParsedFile(
        cppProvider,
        `template<class T> Box<T> make();
void f() { make<${spelling}>(); }`,
        'spelling.cpp',
      );
      const make = file?.localDefs.find((d) => d.qualifiedName === 'make');
      const site = file?.referenceSites.find((s) => s.name === 'make');
      if (!file || !make || !site) throw new Error('Missing factory declaration or call');
      const result = cppFactoryTypeArgument(
        make,
        [spelling],
        { rawName: 'Box<T>', declaredAtScope: file.moduleScope, source: 'return-annotation' },
        site,
      );
      expect(result).toMatchObject({
        rawName: `Box<${spelling}>`,
        typeArgs: [{ rawName: spelling === 'const Widget' ? 'Widget' : spelling }],
      });
    },
  );

  it('preserves the declaration of a template result without dependent arguments', () => {
    const file = extractParsedFile(
      cppProvider,
      `template<class> struct Box {};
template<class T> Box<decltype(1)> make(T);
void f() { make(1); }`,
      'returns.cpp',
    );
    const make = file?.localDefs.find((d) => d.qualifiedName === 'make');
    const site = file?.referenceSites.find((s) => s.name === 'make');
    if (!file || !make || !site) throw new Error('Missing factory declaration or call');
    const result = (rawName: string) => ({
      rawName,
      declaredAtScope: file.moduleScope,
      source: 'return-annotation' as const,
    });
    for (const spelling of ['Box<decltype(1)>', 'Box<decltype(q::T)>', 'Box<decltype("T")>']) {
      const declared = result(spelling);
      expect(cppFactoryTypeArgument(make, [], declared, site)).toBe(declared);
    }
    expect(cppFactoryTypeArgument(make, [], result('Box<decltype(T{})>'), site)).toBeUndefined();
  });

  it.each(['T*', 'T*&', 'T*&&'])('keeps the origin of %s across defaults', (type) => {
    const file = extractParsedFile(
      cppProvider,
      `struct Widget {};
template<class> struct Box {};
template<class T, class U = ${type}, class V = U, class W = Box<T*>> V make();
void f() { make<Widget>(); }`,
      'defaults.cpp',
    );
    const make = file?.localDefs.find((d) => d.qualifiedName === 'make');
    const site = file?.referenceSites.find((s) => s.name === 'make');
    if (!file || !make || !site) throw new Error('Missing factory declaration or call');
    const argument = (rawName: string) =>
      cppFactoryTypeArgument(
        make,
        ['Widget'],
        { rawName, declaredAtScope: file.moduleScope, source: 'return-annotation' },
        site,
      );
    const pointer = {
      rawName: 'Widget',
      declaredSpelling: 'Widget*',
      declaredAtScope: site.inScope,
      lookupPosition: site.atRange,
    };
    expect(argument('U')).toMatchObject(pointer);
    expect(argument('V')).toMatchObject(pointer);
    expect(argument('W')).toMatchObject({
      rawName: 'Box<Widget*>',
      declaredAtScope: file.moduleScope,
      typeArgs: [pointer],
    });
  });

  it('accepts grouped expressions only inside a complete factory argument list', () => {
    const element = (args: string) =>
      cppStandardFactoryElement('std::make_shared' + args, () => true);
    expect(element('<Box<(2 > 1)>>')).toBe('Box<(2 > 1)>');
    expect(element('<Box<(2 << 1), int>, Other>')).toBe('Box<(2 << 1), int>');
    for (const args of [
      '<>',
      '<,Dog>',
      '<Dog,>',
      '<Dog,,Cat>',
      '<Dog>tail',
      '<Box<(2 > 1)>',
      '<Box<(2 > 1]>>',
    ]) {
      expect(element(args), args).toBeUndefined();
    }
  });
});

/**
 * Which name a declaration binds, and to what type — for the shapes where the
 * written declaration names no type directly (`auto`) or names it in a way only
 * one syntactic position may claim (a function prototype).
 */
describe('C++ deduced and prototype type bindings', () => {
  function rawTypeOf(src: string, name: string): string | undefined {
    const parsed = extractParsedFile(cppProvider, src, 'test.cpp');
    const refs = (parsed?.scopes ?? []).flatMap((scope) => {
      const ref = scope.typeBindings.get(name);
      return ref === undefined ? [] : [ref.rawName];
    });
    return refs[0];
  }

  it.each<[string, string, string | undefined]>([
    // `auto` names no type; a leftover placeholder binds nothing.
    ['void f() { auto n = 5; }', 'n', undefined],
    ['auto g = [](auto v) { return v; };', 'v', undefined],
    // A qualified callee is bound as written, like a bare one.
    ['void f() { auto x = make(); }', 'x', 'make'],
    ['void f() { auto x = rp::make(); }', 'x', 'rp::make'],
    ['void f() { auto x = a::b::make(); }', 'x', 'a::b::make'],
    // Standard wrappers expose the element. Other factories need return type lookup.
    ['void f() { auto x = std::make_shared<Dog>(); }', 'x', 'Dog'],
    ['void f() { auto x = ::std::make_optional<pets::Dog>(); }', 'x', 'pets::Dog'],
    ['void f() { auto x = app::make_optional<Dog>(); }', 'x', 'app::make_optional<Dog>'],
    // A prototype records its return type at namespace scope, through an
    // include guard, and never in a function body (the most vexing parse).
    ['D makeD();', 'makeD', 'D'],
    ['D* makeP();', 'makeP', 'D'],
    ['#ifndef G\n#define G\nnamespace rp { C make(); }\n#endif\n', 'make', 'C'],
    ['void f() { E y(); }', 'y', undefined],
    // An out-of-class member definition must never overwrite a same-name free
    // function's return binding in the enclosing scope (#4562).
    [
      'struct User {}; struct Admin {}; struct Foo { User pick(); };\n' +
        'Admin pick() { return Admin{}; }\n' +
        'User Foo::pick() { return User{}; }\n',
      'pick',
      'Admin',
    ],
  ])('%s binds %s to %s', (src, name, expected) => {
    expect(rawTypeOf(src, name)).toBe(expected);
  });

  it('keeps out-of-class method bindings out of the enclosing module scope (#4562)', () => {
    const src = `
      struct User {};
      struct Admin {};
      struct Foo { User u; User pick(); };
      Admin pick() { return Admin{}; }
      User Foo::pick() { return u; }
    `;
    const parsed = extractParsedFile(cppProvider, src, 'main.cpp');
    const moduleScope = parsed?.scopes.find((s) => s.kind === 'Module');
    const fooScope = parsed?.scopes.find(
      (s) => s.kind === 'Class' && s.ownedDefs.some((d) => d.qualifiedName === 'Foo'),
    );

    expect(moduleScope?.typeBindings.get('pick')?.rawName).toBe('Admin');
    expect(fooScope?.typeBindings.get('pick')?.rawName).toBe('User');
    expect(moduleScope?.bindings.get('pick')?.map((b) => b.def.qualifiedName)).toEqual(['pick']);
    expect(
      parsed?.localDefs.some((def) => def.type === 'Method' && def.qualifiedName === 'Foo.pick'),
    ).toBe(true);
  });
});

describe('written operator positions', () => {
  it('keeps distinct synthetic operator references on their actual tokens', () => {
    const source = 'int combine(A a, A b, A c) { return a + b + c; }';
    const operators = emitCppScopeCaptures(source, 'operators.cpp')
      .filter((match) => match['@reference.operator'])
      .map((match) => match['@reference.name']);
    const columns = [...new Set(operators.map((capture) => capture.range.startCol))].sort(
      (a, b) => a - b,
    );
    expect(columns).toEqual([source.indexOf('+'), source.lastIndexOf('+')]);
    for (const operator of operators) {
      expect(operator.range.endCol - operator.range.startCol).toBe(1);
    }
  });
});

describe('C++ conversion operators and temporary arg types (#1893 A3)', () => {
  it('distinguishes unknown explicit specifiers from explicit-only conversions', () => {
    const file = 'conditional-index.cpp';
    emitCppScopeCaptures(
      `
      struct Uncertain { explicit(sizeof(long) == 8) operator int() const; };
      struct Shadowed {
        enum { Flag = true };
        template<bool Flag = false> explicit(Flag) operator int() const;
      };
      struct Explicit { explicit(true) operator int() const; };
      struct Either { explicit(sizeof(long) == 8) operator int() const; operator short() const; };
      struct Mixed { explicit(sizeof(long) == 8) operator int() const; explicit operator short() const; };
      struct Partial { explicit(false && (1 / 0 == 1)) operator int() const; };
      struct Invalid { explicit(1 / 0 == 1) operator int() const; };
      struct Masked { explicit(((1 | 2) ^ 3) != 0) operator int() const; };
      struct Width { explicit(200u * 200u != 40000u) operator int() const; };
      struct Overflow { explicit(4294967295u * 2u < 1u) operator int() const; };
    `,
      file,
    );
    const facts = new Map(cppIndexDeclarations(file).map((fact) => [fact.name, fact]));
    for (const name of ['Uncertain', 'Shadowed', 'Mixed', 'Invalid', 'Overflow']) {
      const fact = facts.get(name);
      expect(fact?.explicitConversionsOnly).toBeUndefined();
      expect(fact?.conditionalExplicit).toBe(true);
    }
    expect(facts.get('Explicit')?.explicitConversionsOnly).toBe(true);
    expect(facts.get('Explicit')?.conditionalExplicit).toBeUndefined();
    for (const name of ['Either', 'Partial', 'Masked', 'Width']) {
      expect(facts.get(name)?.arithmeticConversion).toBe(true);
      expect(facts.get(name)?.conditionalExplicit).toBeUndefined();
    }
  });

  it('requires a wide operand before folding sums or products above INT_MAX', () => {
    const file = 'operand-width.cpp';
    emitCppScopeCaptures(
      `
      struct Product { explicit(2000000000 * 2 > 0) operator int() const; };
      struct Sum { explicit(2147483647 + 1 > 0) operator int() const; };
      struct Boolean { explicit(2147483647 + (3LL > 0) > 0) operator int() const; };
      struct WideProduct { explicit(2000000000LL * 2 > 0) operator int() const; };
      struct WideSum { explicit(2147483647 + 1ll > 0) operator int() const; };
      struct WideValue { explicit(2147483648 + 1 > 0) operator int() const; };
      `,
      file,
    );
    const facts = new Map(cppIndexDeclarations(file).map((fact) => [fact.name, fact]));
    for (const name of ['Product', 'Sum', 'Boolean'])
      expect(facts.get(name)?.conditionalExplicit, name).toBe(true);
    for (const name of ['WideProduct', 'WideSum', 'WideValue'])
      expect(facts.get(name)?.explicitConversionsOnly, name).toBe(true);
  });

  it('keeps C++23 size literals exact and width-dependent arithmetic unresolved', () => {
    const file = 'size-conditions.cpp';
    emitCppScopeCaptures(
      `
      struct Signed { explicit(50000z > 0) operator int() const; };
      struct False { explicit(50000Z == 0) operator int() const; };
      struct Unsigned { explicit(70000uz > 0) operator int() const; };
      struct Hex { explicit(0x10000z == 65536) operator int() const; };
      struct Upper { explicit(0xffff'ffff'ffff'ffffuZ > 0) operator int() const; };
      struct Width { explicit(0xffff'ffffuZ + 1uz != 0) operator int() const; };
      struct Oversized { explicit(18446744073709551616uz != 0) operator int() const; };
      `,
      file,
    );
    const facts = new Map(cppIndexDeclarations(file).map((fact) => [fact.name, fact]));
    for (const name of ['Signed', 'Unsigned', 'Hex', 'Upper']) {
      expect(facts.get(name)?.explicitConversionsOnly, name).toBe(true);
    }
    expect(facts.get('False')?.arithmeticConversion).toBe(true);
    for (const name of ['Width', 'Oversized']) {
      expect(facts.get(name)?.conditionalExplicit, name).toBe(true);
    }
  });

  it('keeps conditional operators that could add a different accessible conversion', () => {
    const file = 'conditional-family.cpp';
    emitCppScopeCaptures(
      `
      struct Number { operator int() const; explicit(sizeof(long) == 4) operator int*() const; };
      struct Pointer { explicit(sizeof(long) == 4) operator int() const; operator int*() const; };
      struct Private { operator int() const; private: explicit(sizeof(long) == 4) operator int*() const; };
      struct Deleted { operator int() const; explicit(sizeof(long) == 4) operator int*() const = delete; };
      `,
      file,
    );
    const facts = new Map(cppIndexDeclarations(file).map((fact) => [fact.name, fact]));
    expect(facts.get('Number')).toMatchObject({
      arithmeticConversion: true,
      conditionalExplicit: true,
    });
    expect(facts.get('Pointer')).toMatchObject({
      pointerConversionsOnly: true,
      conditionalExplicit: true,
    });
    expect(facts.get('Private')).toMatchObject({
      arithmeticConversion: true,
      memberConditionalExplicit: true,
    });
    for (const name of ['Private', 'Deleted']) {
      expect(facts.get(name)?.conditionalExplicit).toBeUndefined();
    }
  });

  it('captures inline, prototype, out-of-line, explicit, and deleted conversion operators', () => {
    const matches = emitCppScopeCaptures(
      `
        struct Celsius {
          operator double() const { return 1.0; }
          operator int() const;
          explicit operator bool() const;
          operator long() const = delete;
        };
        Celsius::operator int() const { return 1; }
      `,
      'ops.cpp',
    );

    const methods = matches
      .filter((m) => m['@declaration.method'] !== undefined)
      .map((m) => ({
        name: m['@declaration.name']?.text,
        qualifiedName: m['@declaration.qualified_name']?.text,
        returnType: m['@declaration.return-type']?.text,
        explicit: m['@declaration.is-explicit']?.text,
        deleted: m['@declaration.is-deleted']?.text,
        paramCount: m['@declaration.parameter-count']?.text,
      }));

    expect(methods).toContainEqual({
      name: 'operator double() const',
      qualifiedName: undefined,
      returnType: 'double',
      explicit: undefined,
      deleted: undefined,
      paramCount: '0',
    });
    expect(methods).toContainEqual({
      name: 'operator int() const',
      qualifiedName: undefined,
      returnType: 'int',
      explicit: undefined,
      deleted: undefined,
      paramCount: '0',
    });
    expect(methods).toContainEqual({
      name: 'operator bool() const',
      qualifiedName: undefined,
      returnType: 'bool',
      explicit: 'true',
      deleted: undefined,
      paramCount: '0',
    });
    expect(methods).toContainEqual({
      name: 'operator long() const',
      qualifiedName: undefined,
      returnType: 'long',
      explicit: undefined,
      deleted: 'true',
      paramCount: '0',
    });
    expect(methods).toContainEqual({
      name: 'operator int() const',
      qualifiedName: 'Celsius.operator int() const',
      returnType: 'int',
      explicit: undefined,
      deleted: undefined,
      paramCount: '0',
    });
  });

  it('captures deeply nested out-of-line conversion operators and qualified temporaries', () => {
    const matches = emitCppScopeCaptures(
      `
        namespace a { namespace b { struct Widget { operator double() const; }; } }
        a::b::Widget::operator double() const { return 1.0; }
        void log(double);
        void test() {
          log(a::b::Widget{});
          log(a::b::Widget());
        }
      `,
      'temps.cpp',
    );
    const qualifiedOutOfLine = matches.find(
      (m) =>
        m['@declaration.method'] !== undefined &&
        m['@declaration.qualified_name']?.text === 'a.b.Widget.operator double() const',
    );
    expect(qualifiedOutOfLine).toBeDefined();

    const argTypes = matches
      .filter(
        (m) =>
          m['@reference.call.free'] !== undefined &&
          m['@reference.name']?.text === 'log' &&
          m['@reference.parameter-types'] !== undefined,
      )
      .map((m) => JSON.parse(m['@reference.parameter-types']?.text ?? '[]'));

    expect(argTypes).toEqual([['a::b::Widget'], ['a::b::Widget']]);
  });

  it('infers constructed class temporary argument types for braced and paren temporaries', () => {
    const matches = emitCppScopeCaptures(
      `
        struct Celsius {};
        union TempUnion {};
        struct Widget {};
        namespace factory { int Widget(); }
        void log(double);
        void test() {
          log(Celsius{});
          log(Celsius());
          log(TempUnion());
          log(factory::Widget());
        }
      `,
      'temps.cpp',
    );
    const argTypes = matches
      .filter(
        (m) =>
          m['@reference.call.free'] !== undefined &&
          m['@reference.name']?.text === 'log' &&
          m['@reference.parameter-types'] !== undefined,
      )
      .map((m) => JSON.parse(m['@reference.parameter-types']?.text ?? '[]'));

    expect(argTypes).toEqual([['Celsius'], ['Celsius'], ['TempUnion'], ['']]);
  });

  it('distinguishes qualified temporaries from qualified free calls with the same leaf name', () => {
    const source = `namespace types { struct Widget { Widget(); }; }
namespace other { struct Widget { Widget(); }; }
namespace factory { int Widget(); }
void consume(...);
void run() {
  consume(types::Widget());
  consume(factory::Widget());
}`;
    const calls = emitCppScopeCaptures(source, 'qualified.cpp').filter(
      (m) =>
        m['@reference.name']?.text === 'Widget' &&
        (m['@reference.call.constructor'] || m['@reference.call.qualified']),
    );
    expect(calls[0]?.['@reference.qualified-name']?.text).toBe('types.Widget');
    expect(
      calls.map((m) => [
        m['@reference.call.constructor']?.text,
        m['@reference.call.qualified']?.text,
      ]),
    ).toEqual([
      ['types::Widget()', undefined],
      [undefined, 'factory::Widget()'],
    ]);
  });

  it('uses the nearest visible declaration when typing a parenthesized temporary', () => {
    const source = readFileSync(
      new URL('../../../fixtures/cpp-temporary-lookup/names.cpp', import.meta.url),
      'utf8',
    );
    const matches = emitCppScopeCaptures(source, 'names.cpp');
    const args = matches
      .filter((match) => match['@reference.name']?.text === 'take')
      .map((match) => JSON.parse(match['@reference.parameter-types'].text));
    expect(args).toEqual([['Widget'], ['Callable'], [''], ['Callable'], [''], ['Later'], ['']]);
    const laterCalls = matches.filter((match) => match['@reference.name']?.text === 'Later');
    expect(laterCalls.map((match) => Boolean(match['@reference.call.constructor']))).toEqual([
      true,
      false,
    ]);
    expect(laterCalls.map((match) => Boolean(match['@reference.call.free']))).toEqual([
      false,
      true,
    ]);
  });

  it('uses the nearest visible declaration throughout an inline member body', () => {
    const source = readFileSync(
      new URL('../../../fixtures/cpp-temporary-lookup/members.cpp', import.meta.url),
      'utf8',
    );
    const argumentsAtCalls = emitCppScopeCaptures(source, 'members.cpp')
      .filter((match) => match['@reference.name']?.text === 'pick')
      .map((match) => JSON.parse(match['@reference.parameter-types'].text));
    expect(argumentsAtCalls).toEqual([[''], ['Nested']]);
  });

  it('does not type a call to a function as a class temporary when a function hides the class', () => {
    const matches = emitCppScopeCaptures(
      `
        namespace other { struct Widget {}; }
        int Widget();
        struct Gadget { Gadget(); };
        namespace factory { int Sprocket(); }
        struct Sprocket {};
        void log(int);
        void test() {
          log(Widget());
          log(Gadget());
          log(Sprocket());
        }
      `,
      'hidden.cpp',
    );
    const argTypes = matches
      .filter(
        (m) =>
          m['@reference.call.free'] !== undefined &&
          m['@reference.name']?.text === 'log' &&
          m['@reference.parameter-types'] !== undefined,
      )
      .map((m) => JSON.parse(m['@reference.parameter-types']?.text ?? '[]'));

    // `Widget()` calls the global function (the class is in another namespace);
    // a constructor does not hide its class; a function in another namespace
    // does not hide a class the call site can see.
    expect(argTypes).toEqual([[''], ['Gadget'], ['Sprocket']]);
  });
});

describe('C++ argument value categories and multi-level qualifiers (#4418)', () => {
  const argClasses = (src: string, callee: string) =>
    emitCppScopeCaptures(src, 'cat.cpp')
      .filter(
        (m) =>
          m['@reference.call.free'] !== undefined &&
          m['@reference.name']?.text === callee &&
          m['@reference.parameter-type-classes'] !== undefined,
      )
      .map((m) => JSON.parse(m['@reference.parameter-type-classes']?.text ?? '[]'));

  it('captures only the terminal template arguments of a qualified type', () => {
    const classes = argClasses(
      `void probe() {
        Outer<int>::Wrap<Cat> v;
        target(v, Outer<int>::Wrap<Cat>{}, Outer<int>::Plain{}, Wrap<q::Cat>{}, Outer<double>::Plain{});
      }`,
      'target',
    );
    expect(
      classes[0].map((type: { templateArguments?: string[] }) => type.templateArguments),
    ).toEqual([['Cat'], ['Cat'], undefined, ['q::Cat'], undefined]);
    expect(classes[0]).toMatchObject([
      { base: 'Outer<int>::Wrap' },
      { base: 'Outer<int>::Wrap' },
      { typeIdentity: 'Outer<int>::Plain' },
      { base: 'Wrap' },
      { typeIdentity: 'Outer<double>::Plain' },
    ]);
  });

  it('preserves the distinction between ordinary unary calls and explicit template arguments', () => {
    const classes = argClasses('void probe(int x) { forward(x); forward<long>(x); }', 'forward');
    expect(classes[0]).toMatchObject([{ base: 'int', singleArgumentDeduction: true }]);
    expect(classes[1]).toHaveLength(1);
    expect(classes[1][0]).not.toHaveProperty('singleArgumentDeduction');
  });

  it('accepts a constructed temporary for deduction, but not a bare initializer list', () => {
    const classes = argClasses(
      'struct W {}; void probe() { forward(W{}); forward(W()); forward({}); }',
      'forward',
    );
    expect(classes[0]).toMatchObject([{ base: 'W', singleArgumentDeduction: true }]);
    expect(classes[1]).toMatchObject([{ base: 'W', singleArgumentDeduction: true }]);
    expect(classes[2][0]).not.toHaveProperty('singleArgumentDeduction');
  });

  it('uses the outer declaration in a default argument before a later parameter', () => {
    const classes = argClasses(
      'long y; int target(int); int target(long); void probe(int x = target(y), int y = 0);',
      'target',
    );
    expect(classes).toMatchObject([[{ base: 'int', typeIdentity: 'long' }]]);
  });

  it('keeps locals and parameters ahead of names introduced by a using-directive', () => {
    const classes = argClasses(
      `
      namespace N { double x; double only; }
      void take(int);
      void f(int x) {
        using namespace N;
        take(x);
        { char x; { using namespace N; take(x); } }
        take(only);
      }`,
      'take',
    );
    expect(classes).toMatchObject([[{ base: 'int' }], [{ base: 'char' }], [{ base: 'unknown' }]]);
  });

  it('marks literals and class temporaries as rvalues and named variables as lvalues', () => {
    const classes = argClasses(
      `
        struct Widget {};
        Widget make();
        void take(int&);
        void test(int param) {
          int x = 0;
          const int cx = 0;
          take(1);
          take(2.5);
          take(x);
          take(cx);
          take(param);
          take(Widget());
          take(Widget{});
          take(x + 1);
          take(make());
          take(unknown_name);
        }
      `,
      'take',
    ).map((c) => c[0].valueCategory);
    expect(classes).toEqual([
      'rvalue', // 1
      'rvalue', // 2.5
      'lvalue', // x
      'lvalue', // cx
      'lvalue', // param
      'rvalue', // Widget()
      'rvalue', // Widget{}
      undefined, // x + 1
      undefined, // make()
      undefined, // an undeclared name
    ]);
  });

  it('types an integer literal with the first type of [lex.icon] that holds its value', () => {
    // Expected types are what g++ -std=c++23 on LP64 reports through decltype for each literal.
    const literals: Array<[string, string]> = [
      ['2147483647', 'int'],
      ['2147483648', 'long'],
      ['4294967296', 'long'],
      ['9223372036854775807', 'long'],
      ['0x7fffffff', 'int'],
      ['0x80000000', 'unsigned int'],
      ['0xffffffff', 'unsigned int'],
      ['0x100000000', 'long'],
      ['0xffffffffffffffff', 'unsigned long'],
      ['4294967295u', 'unsigned int'],
      ['4294967296u', 'unsigned long'],
      ['3000000000L', 'long'],
      ['3000000000LL', 'long long'],
      ['0x8000000000000000LL', 'unsigned long long'],
      ['18446744073709551615ull', 'unsigned long long'],
      ['2z', 'long'],
      ['0x2Z', 'long'],
      ["0b1'0uZ", 'unsigned long'],
      ['2ZU', 'unsigned long'],
      ['18446744073709551615uz', 'unsigned long'],
      ["1'000'000'000'000", 'long'],
    ];
    const classes = argClasses(
      `
        void take(int);
        void test() {
          ${literals.map(([text]) => `take(${text});`).join('\n')}
        }
      `,
      'take',
    ).map((c) => c[0]);
    expect(classes).toHaveLength(literals.length);
    classes.forEach((typeClass, i) => {
      expect(typeClass.base, literals[i][0]).toBe('int');
      expect(typeClass.typeIdentity ?? 'int', literals[i][0]).toBe(literals[i][1]);
      expect(typeClass.valueCategory, literals[i][0]).toBe('rvalue');
    });
  });

  it('leaves an integer literal that no integer type holds unclassified', () => {
    const classes = argClasses(
      `
        void take(int);
        void test() { take(18446744073709551616); take(9223372036854775808z); take(18446744073709551616uz); }
      `,
      'take',
    ).map((c) => c[0].cv);
    expect(classes).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it('leaves string literals, braced lists and GNU compound literals unclassified', () => {
    const classes = argClasses(
      `
        struct Widget { int v; };
        void take(const char*);
        void test() {
          take("text");
          take({1, 2});
          take((Widget){1});
        }
      `,
      'take',
    ).map((c) => c[0].valueCategory);
    expect(classes).toEqual([undefined, undefined, undefined]);
  });

  it('records the qualifier of each level of a declared multi-level pointer', () => {
    const classes = argClasses(
      `
        void take(const int* const*);
        void test() {
          int* const* a = nullptr;
          const int** b = nullptr;
          take(a);
          take(b);
        }
      `,
      'take',
    ).map((c) => c[0].cvLevels);
    expect(classes).toEqual([
      ['none', 'const'],
      ['const', 'none'],
    ]);
  });

  it('marks only an rvalue reference to a deduced type as a forwarding reference', () => {
    const matches = emitCppScopeCaptures(
      `
        template <class T> void fw(T&&);
        template <class T> void cfw(const T&&);
        template <class T> void lref(T&);
        void plain(int&&);
        struct Widget {};
        void cls(Widget&&);
        void abbreviated(auto&&);
        template <class T> struct Box {
          void put(T&&);
          template<class U> void putGeneric(U&&);
        };
        template <class U> void other(Widget&&, U&&);
      `,
      'fwd.cpp',
    );
    const forwarding = (name: string) =>
      matches
        .filter(
          (m) =>
            m['@declaration.name']?.text === name &&
            m['@declaration.parameter-type-classes'] !== undefined,
        )
        .flatMap((m) => JSON.parse(m['@declaration.parameter-type-classes']?.text ?? '[]'))
        .map((c: { forwardingReference?: boolean }) => c.forwardingReference === true);
    expect(forwarding('fw')).toEqual([true]);
    expect(forwarding('cfw')).toEqual([false]);
    expect(forwarding('lref')).toEqual([false]);
    expect(forwarding('plain')).toEqual([false]);
    expect(forwarding('cls')).toEqual([false]);
    expect(forwarding('abbreviated')).toEqual([true]);
    expect(forwarding('put')).toEqual([false]);
    expect(forwarding('putGeneric')).toEqual([true]);
    expect(forwarding('other')).toEqual([false, true]);
  });
});

describe('C++ method parameter classes from the method extractor (#4418)', () => {
  it('marks forwarding references and records pointer levels on class member parameters', () => {
    const parser = new Parser();
    parser.setLanguage(getLanguageGrammar(SupportedLanguages.CPlusPlus)!);
    const tree = parser.parse(`
      template <class T> struct Box {
        void put(T&&);
        template<class U> void putGeneric(U&&);
        void plain(int&&, int* const** pp, int** qq = nullptr, auto&&... rest);
      };
    `);
    const owner = tree.rootNode.descendantsOfType('struct_specifier')[0]!;
    const { methods } = createMethodExtractor(cppMethodConfig).extract(owner, {
      language: SupportedLanguages.CPlusPlus,
      filePath: 'box.cpp',
    })!;
    const classesOf = (name: string) =>
      methods.find((m) => m.name === name)!.parameters.map((p) => p.typeClass);
    expect(classesOf('put')[0]).toMatchObject({ base: 'T', indirection: 'rvalue-ref' });
    expect(classesOf('put')[0]).not.toHaveProperty('forwardingReference');
    expect(classesOf('putGeneric')[0]).toMatchObject({ base: 'U', forwardingReference: true });
    const plain = classesOf('plain');
    expect(plain[0]).toMatchObject({ base: 'int', indirection: 'rvalue-ref' });
    expect(plain[0]).not.toHaveProperty('forwardingReference');
    expect(plain[1]).toMatchObject({ pointerDepth: 3, cvLevels: ['none', 'const', 'none'] });
    expect(plain[2]).toMatchObject({ pointerDepth: 2, cvLevels: ['none', 'none'] });
  });
});
