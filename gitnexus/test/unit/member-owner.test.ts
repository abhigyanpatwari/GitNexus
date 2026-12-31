/**
 * How a member finds its owner on the worker path (#2874): the owner name that
 * qualifies its id and the class node an out-of-line definition belongs to.
 */
import { describe, it, expect } from 'vitest';
import Parser from 'tree-sitter';
import Cpp from 'tree-sitter-cpp';
import Ruby from 'tree-sitter-ruby';
import { SupportedLanguages } from 'gitnexus-shared';
import { providers } from '../../src/core/ingestion/languages/index.js';
import type { LanguageProvider } from '../../src/core/ingestion/language-provider.js';
import {
  findEnclosingClassInfo,
  type SyntaxNode,
} from '../../src/core/ingestion/utils/ast-helpers.js';
import {
  detachedMemberOwner,
  findClassNodeByQualifiedName,
  getQualifiedOwnerNameForProvider,
  memberOwnerName,
} from '../../src/core/ingestion/workers/member-owner.js';

const cpp = providers[SupportedLanguages.CPlusPlus];
const ruby = providers[SupportedLanguages.Ruby];
const go = providers[SupportedLanguages.Go];

const parse = (language: unknown, source: string): SyntaxNode => {
  const parser = new Parser();
  parser.setLanguage(language as Parser.Language);
  return parser.parse(source).rootNode as SyntaxNode;
};
const last = (root: SyntaxNode, type: string): SyntaxNode => {
  const nodes = root.descendantsOfType(type);
  return nodes[nodes.length - 1];
};

/** The enclosing class info of the last `type` node, as the worker asks for it. */
const memberInfo = (
  provider: LanguageProvider,
  root: SyntaxNode,
  type: string,
  qualifiedMemberIds = provider.classExtractor?.qualifiedMemberIds,
  getQualifiedOwnerName = getQualifiedOwnerNameForProvider(provider),
) =>
  findEnclosingClassInfo(
    last(root, type),
    'f',
    provider.resolveEnclosingOwner,
    getQualifiedOwnerName,
    provider.resolveFileTypeOwner,
    provider.resolveContainerTypeOwner,
    { resolveDetachedOwnerName: provider.resolveDetachedOwnerName, qualifiedMemberIds },
  );

describe('findEnclosingClassInfo qualifiedClassName', () => {
  it('names a member by the qualified path of its owner when the language opts in', () => {
    const root = parse(Cpp, 'namespace N { struct Box { void save(); }; }');
    expect(memberInfo(cpp, root, 'field_declaration')?.qualifiedClassName).toBe('N.Box');
    expect(memberInfo(cpp, root, 'field_declaration', false)?.qualifiedClassName).toBeUndefined();
  });

  it('adds nothing when the qualified path is the bare name', () => {
    const root = parse(Cpp, 'struct Box { void save(); };');
    const info = memberInfo(cpp, root, 'field_declaration');
    expect(info?.className).toBe('Box');
    expect(info?.qualifiedClassName).toBeUndefined();
  });

  it('keeps the template arguments of the class unless the path carries them', () => {
    const root = parse(Cpp, 'namespace N { template <> struct Box<bool> { void save(); }; }');
    const named = (qualified: string | null) =>
      memberInfo(cpp, root, 'field_declaration', true, () => qualified)?.qualifiedClassName;
    expect(named('N.Box')).toBe('N.Box<bool>');
    expect(named('N.Box<bool>')).toBe('N.Box<bool>');
    expect(named(null)).toBeUndefined();
  });

  it.each([
    ['CRLF', '\r\n'],
    ['LF', '\n'],
  ])('names the owner of a specialization split across lines on one line (%s, #4384)', (_, eol) => {
    const source = (namespaced: boolean) =>
      [
        ...(namespaced ? ['namespace fmt {'] : []),
        'template <typename Char, typename Duration>',
        'struct formatter<std::chrono::time_point<std::chrono::system_clock, Duration>,',
        '                 Char> : formatter<std::tm, Char> {',
        '  void save();',
        '};',
        ...(namespaced ? ['}'] : []),
      ].join(eol);
    const owner = 'formatter<std::chrono::time_point<std::chrono::system_clock, Duration>, Char>';

    const bare = memberInfo(cpp, parse(Cpp, source(false)), 'field_declaration');
    expect(bare?.className).toBe(owner);
    expect(memberOwnerName(bare)).toBe(owner);

    const namespaced = memberInfo(cpp, parse(Cpp, source(true)), 'field_declaration');
    expect(namespaced?.className).toBe(owner);
    expect(memberOwnerName(namespaced)).toBe(`fmt.${owner}`);

    // The owner ids already drop the whitespace through extractTemplateArguments.
    for (const id of [bare?.classId, namespaced?.classId, namespaced?.qualifiedClassId]) {
      expect(id).toMatch(/~std::chrono::time_point<std::chrono::system_clock,Duration>,Char$/);
      expect(id).not.toMatch(/[\r\n]/);
    }
  });

  it('qualifies a member nested in a module', () => {
    const root = parse(Ruby, 'module N\n  class Box\n    def save; end\n  end\nend\n');
    expect(memberInfo(ruby, root, 'method')?.qualifiedClassName).toBe('N.Box');
  });
});

describe('getQualifiedOwnerNameForProvider', () => {
  it('is undefined unless the language keys types by qualified path', () => {
    expect(getQualifiedOwnerNameForProvider(go)).toBeUndefined();
    expect(getQualifiedOwnerNameForProvider({} as LanguageProvider)).toBeUndefined();
  });

  it('falls back to the scope walk, then to null', () => {
    const root = parse(Ruby, 'module A\n  module B\n    def go; end\n  end\nend\n');
    const qualify = getQualifiedOwnerNameForProvider(ruby)!;
    const moduleNode = last(root, 'module');
    expect(ruby.classExtractor!.extractQualifiedName(moduleNode, 'B')).toBeNull();
    expect(qualify(moduleNode, 'B')).toBe(ruby.classExtractor!.qualifyScopeName!(moduleNode, 'B'));
    const bare = getQualifiedOwnerNameForProvider({
      classExtractor: { qualifiedNodeId: true, extractQualifiedName: () => null },
    } as unknown as LanguageProvider)!;
    expect(bare(root, 'B')).toBeNull();
  });
});

describe('detachedMemberOwner', () => {
  it('names the owner of an out-of-line definition only for languages that opt in', () => {
    const def = last(parse(Cpp, 'namespace N { void Box::save() {} }'), 'function_definition');
    expect(detachedMemberOwner(cpp, def)).toBe('N.Box');
    expect(
      detachedMemberOwner(
        { ...cpp, classExtractor: { ...cpp.classExtractor!, qualifiedMemberIds: false } },
        def,
      ),
    ).toBeUndefined();
    expect(detachedMemberOwner({} as LanguageProvider, def)).toBeUndefined();
  });

  it.each([
    ['CRLF', '\r\n'],
    ['LF', '\n'],
  ])('names an out-of-line owner written across lines on one line (%s, #4384)', (_, eol) => {
    const root = parse(
      Cpp,
      [
        'namespace N {',
        'template <> struct Pair<int,',
        '                        bool> { void save(); };',
        '}',
        'void N::Pair<int,',
        '             bool>::save() { save(); }',
      ].join(eol),
    );
    const def = last(root, 'function_definition');
    const owner = 'N.Pair<int, bool>';
    // The definition, its body and the in-class declaration share one owner,
    // so the declaration and the definition stay one node.
    expect(memberOwnerName(memberInfo(cpp, root, 'field_declaration'))).toBe(owner);
    expect(detachedMemberOwner(cpp, def)).toBe(owner);
    expect(memberInfo(cpp, root, 'call_expression')?.className).toBe(owner);
    // The class lookup still matches the owner as written.
    expect(findClassNodeByQualifiedName(def, cpp)?.startPosition.row).toBe(1);
  });

  it.each([
    ['Outer<int, bool>', 'Outer<int, bool>', 'Outer<int,bool>.Inner'],
    ['Outer<int, bool>', 'Outer<int,bool>', 'Outer<int,bool>.Inner'],
    ['Outer<unsigned int>', 'Outer<unsigned  int>', 'Outer<unsigned int>.Inner'],
    ['Outer<unsignedint>', 'Outer<unsignedint>', 'Outer<unsignedint>.Inner'],
    ['Box<N::T>', 'Box<N::T>', 'Box<N.T>.Inner'],
  ])(
    'names a member of a type nested in %s like its declaration (defined through %s)',
    (declared, defined, owner) => {
      const root = parse(
        Cpp,
        [
          `template <> struct ${declared} { struct Inner { void m(); }; };`,
          `void ${defined}::Inner::m() { m(); }`,
        ].join('\n'),
      );
      const def = last(root, 'function_definition');
      // The in-class and detached paths must agree on the enclosing specialization.
      expect(memberOwnerName(memberInfo(cpp, root, 'field_declaration'))).toBe(owner);
      expect(detachedMemberOwner(cpp, def)).toBe(owner);
      expect(memberInfo(cpp, root, 'call_expression')?.className).toBe(owner);
    },
  );
});

describe('memberOwnerName', () => {
  it('prefers the qualified name', () => {
    expect(memberOwnerName({ className: 'Box', qualifiedClassName: 'N.Box' })).toBe('N.Box');
    expect(memberOwnerName({ className: 'Box' })).toBe('Box');
    expect(memberOwnerName(null)).toBeUndefined();
  });
});

describe('findClassNodeByQualifiedName', () => {
  const ownerRow = (source: string, provider?: LanguageProvider) =>
    findClassNodeByQualifiedName(last(parse(Cpp, source), 'function_definition'), provider)
      ?.startPosition.row;

  it('finds the class the provider names, nested or templated', () => {
    expect(
      ownerRow('struct Box {};\nnamespace N { struct Box {}; }\nvoid N::Box::save() {}', cpp),
    ).toBe(1);
    expect(ownerRow('template <class T> struct Box {};\nvoid Box<int>::save() {}', cpp)).toBe(0);
    expect(ownerRow('void Missing::save() {}', cpp)).toBeUndefined();
    expect(ownerRow('namespace { struct Item {}; }\nnamespace { void Item::go() {} }', cpp)).toBe(
      0,
    );
  });

  it('prefers the written specialization even when the primary comes first', () => {
    const source = [
      'template <class T, class U> struct Box {};',
      'template <> struct Box<int, bool> { void f(); };',
      'void Box<int,bool>::f() {}',
    ].join('\n');
    expect(ownerRow(source, cpp)).toBe(1);
  });

  it.each([
    ['template<class T> void Box<T>::f() {}', 1],
    ['void Box<T>::f() {}', 2],
    ['template<class T> void Box<T*>::f() {}', 3],
    ['void Box<T*>::f() {}', 4],
    ['void Box<unsignedint>::f() {}', 5],
    ['void Box<unsigned  int>::f() {}', 6],
  ] as const)('distinguishes the owner in %s', (definition, row) => {
    const source = [
      'struct T {}; struct unsignedint {};',
      'template<class U> struct Box { void f(); };',
      'template<> struct Box<T> { void f(); };',
      'template<class U> struct Box<U*> { void f(); };',
      'template<> struct Box<T*> { void f(); };',
      'template<> struct Box<unsignedint> { void f(); };',
      'template<> struct Box<unsigned int> { void f(); };',
      definition,
    ].join('\n');
    expect(ownerRow(source, cpp)).toBe(row);
  });

  it.each([
    ['template<class U> void Box<U*>::Inner::f() {}', 3],
    ['template<class U> template<class V> void Box<U*>::g() {}', 2],
    ['template<class U> template<class V> void Box<U*>::Inner::h() {}', 3],
    ['template<class U> void Box<U>::Inner::f() {}', 1],
    ['template<class U> void Box<U>::Missing::f() {}', undefined],
  ] as const)('keeps the enclosing template owner of %s', (definition, row) => {
    const source = [
      'template<class T> struct Box {',
      '  struct Inner { void f(); }; };',
      'template<class T> struct Box<T*> {',
      '  struct Inner { void f(); template<class V> void h(); };',
      '  template<class V> void g(); };',
      definition,
    ].join('\n');
    expect(ownerRow(source, cpp)).toBe(row);
  });

  it.each(['类型', 'θVar'])('matches renamed template parameter %s', (name) => {
    const source = [
      'template<class T> struct Box { void f(); };',
      `template<class ${name}> struct Box<${name}*> { void f(); };`,
      'template<class U> void Box<U*>::f() {}',
    ].join('\n');
    expect(ownerRow(source, cpp)).toBe(1);
  });

  it('keeps a member template name when the enclosing parameter is renamed', () => {
    const source = [
      'template<class A, class B> struct X {};',
      'template<class T> struct X<T, typename T::template T<int>> { void f(); };',
      'template<class U> void X<U, typename U::template T<int>>::f() {}',
    ].join('\n');
    expect(ownerRow(source, cpp)).toBe(1);
  });

  it.each(['obj.N', 'ptr->N'])('preserves the member name in %s', (expr) => {
    const source = [
      'struct S { int N; }; constexpr S obj{4}; constexpr auto ptr = &obj;',
      'template<int A, int B> struct Box { void f(); };',
      `template<int N> struct Box<N, ${expr}> { void f(); };`,
      `template<int M> void Box<M, ${expr}>::f() {}`,
    ].join('\n');
    expect(ownerRow(source, cpp)).toBe(2);
  });

  it.each([
    ['void (*F)()', 'void (*G)()'],
    ['void (*F)(int n)', 'void (*G)(int)'],
    ['void (Widget::*F)()', 'void (Widget::*G)()'],
    ['int (&F)[2]', 'int (&G)[2]'],
  ])('uses the declarator name in a partial specialization for %s', (first, second) => {
    const source = [
      'struct Widget {};',
      'template<auto, int> struct X;',
      `template<${first}> struct X<F, 0> { void f(); };`,
      `template<${second}> void X<G, 0>::f() {}`,
    ].join('\n');
    expect(ownerRow(source, cpp)).toBe(2);
  });

  it.each(["'.'", "' '", "'>'"])('keeps %s intact in an explicit owner', (literal) => {
    const source = [
      'template<char C> struct Token {};',
      'template<> struct Token<' + literal + '> { void f(); };',
      'void Token<' + literal + '>::f() {}',
    ].join('\n');
    expect(ownerRow(source, cpp)).toBe(1);
  });

  it('otherwise follows the declarator scope', () => {
    const classes = 'struct Foo {};\n';
    expect(ownerRow(classes + 'void Foo::bar() {}')).toBe(0);
    expect(ownerRow(classes + 'int** Foo::bar() { return 0; }')).toBe(0);
    expect(ownerRow(classes + 'int& Foo::bar() { return x; }')).toBe(0);
    expect(ownerRow(classes + 'void bar() {}')).toBeUndefined();
    expect(ownerRow(classes + 'int (&Foo::bar())[4] { return a; }')).toBeUndefined();
    expect(ownerRow(classes + 'void Bar::baz() {}')).toBeUndefined();
    const struct = last(parse(Cpp, classes), 'struct_specifier');
    expect(findClassNodeByQualifiedName(struct)).toBeNull();
  });
});
