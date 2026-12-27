/**
 * `parseTypeParameterList` — the shared reader behind
 * `SymbolDefinition.typeParameters` (#2833).
 *
 * ── WHAT THIS FILE PINS ───────────────────────────────────────────────────────
 *
 * The DECLARED type-parameter list was captured nowhere before this. Three
 * separate defects traced back to that one absence, and the first block below
 * pins the parse that supplies it while the second pins the fact it unblocks.
 *
 * The parser is deliberately language-NEUTRAL (AGENTS.md R6): it recognizes
 * tokens, not languages, and every token it recognizes it recognizes for all
 * input. So the spellings are asserted together, in one table, rather than
 * per-language — a rule that only fires for one language's spelling would be a
 * language name in shared code wearing a disguise.
 *
 * ── THE C++ SPECIALIZATION DISCRIMINATOR (Gap A) ──────────────────────────────
 *
 * The second block pins the fact rather than an algorithm. Before this work a
 * full specialization `template <> struct Vec<T*>` and a partial
 * `template <class T> struct Vec<T*>` were BYTE-IDENTICAL to the resolver —
 * both carried `templateArguments: ['T*']` and nothing else — so no partial
 * specialization rule could be written at all, correct or otherwise. They are
 * now three distinguishable shapes. Partial ORDERING ("most specialized wins"
 * across several partials) is a real algorithm and is deliberately NOT
 * implemented here; this pins the input it would need, so that whoever writes it
 * finds the discriminator already load-bearing and gets a failure rather than a
 * silent regression if a capture change takes it away again.
 */
import { describe, it, expect } from 'vitest';
import { parseTypeParameterList } from '../../../src/core/ingestion/utils/type-parameters.js';
import { extractParsedFile } from '../../../src/core/ingestion/scope-extractor-bridge.js';
import { cppProvider } from '../../../src/core/ingestion/languages/c-cpp.js';
import type { SymbolDefinition } from 'gitnexus-shared';

describe('parseTypeParameterList', () => {
  it.each([
    // spelling                              expected
    ['<T>', [{ name: 'T' }]],
    [
      '<€É, ‿A, Ŧ₽, €extends, extends₿ extends É>',
      [
        { name: '€É' },
        { name: '‿A' },
        { name: 'Ŧ₽' },
        { name: '€extends' },
        { name: 'extends₿', bound: 'É' },
      ],
    ],
    ['<ÅRight, 変数>', [{ name: 'ÅRight' }, { name: '変数' }]],
    ['<in A\u030a : Repo>', [{ name: 'A\u030a', bound: 'Repo' }]],
    [
      '<𝒯extends extends Repo, extends𝒰>',
      [{ name: '𝒯extends', bound: 'Repo' }, { name: 'extends𝒰' }],
    ],
    ["<'αTest, Δ>", [{ name: 'Δ' }]],
    ['<X\u200CY, Z\u200DT>', [{ name: 'X\u200CY' }, { name: 'Z\u200DT' }]],
    ['<\\u03A9Δ, \\U0001D4AFΩ, X\\u{C5}Suffix, T>', [{ name: 'T' }]],
    ['<T, U>', [{ name: 'T' }, { name: 'U' }]],
    // `extends` (TypeScript, Java) and `:` (Kotlin, Rust) both introduce a bound.
    ['<T extends Repo>', [{ name: 'T', bound: 'Repo' }]],
    ['<T: api::Repo>', [{ name: 'T', bound: 'api::Repo' }]],
    ['<::api::Size N, api::Index M = N>', [{ name: 'N' }, { name: 'M', defaultType: 'N' }]],
    ['<T : Repo>', [{ name: 'T', bound: 'Repo' }]],
    ['<ns::Kind, class T, ::ns::Kind N>', [{ name: 'T' }, { name: 'N' }]],
    // The name is the LAST identifier before the bound, which is what makes a
    // keyword prefix, a variance annotation and a bare name one rule.
    ['<class T>', [{ name: 'T' }]],
    ['<typename T>', [{ name: 'T' }]],
    ['<out T>', [{ name: 'T' }]],
    ['<in T>', [{ name: 'T' }]],
    ['<reified T : Repo>', [{ name: 'T', bound: 'Repo' }]],
    ['<class... Ts>', [{ name: 'Ts' }]],
    // Keep the default separately from the parameter name and its bound.
    ['<class T = int>', [{ name: 'T', defaultType: 'int' }]],
    [
      '<int N = (2 >= 1), bool M = (N <= 3)>',
      [
        { name: 'N', defaultType: '(2 >= 1)' },
        { name: 'M', defaultType: '(N <= 3)' },
      ],
    ],
    ['<T extends Repo = DefaultRepo>', [{ name: 'T', bound: 'Repo', defaultType: 'DefaultRepo' }]],
    // Commas inside a bound are not entry separators.
    [
      '<U, T extends Box<U>=Default<U>>',
      [{ name: 'U' }, { name: 'T', bound: 'Box<U>', defaultType: 'Default<U>' }],
    ],
    ['<T extends Map<K, V>, K>', [{ name: 'T', bound: 'Map<K, V>' }, { name: 'K' }]],
    // An intersection bound is kept VERBATIM — splitting it is the consumer's
    // decision, and `soleBoundBaseName` declines on it rather than guessing.
    ['<T extends Repo & Closeable>', [{ name: 'T', bound: 'Repo & Closeable' }]],
    // A capture that spans the `template` keyword parses like a bare list.
    ['template <class T>', [{ name: 'T' }]],
    [
      'template <class /* ,> */ T, int N = (3 >= 2)>',
      [{ name: 'T' }, { name: 'N', defaultType: '(3 >= 2)' }],
    ],
    ["<'a, /* 'x, > */ T: Repo, 'b>", [{ name: 'T', bound: 'Repo' }]],
    ["<'a, T, 'b>", [{ name: 'T' }]],
    ["<'a, T, /* lifetime */ 'b>", [{ name: 'T' }]],
    ["<'a, T, /* ' */ 'b>", [{ name: 'T' }]],
    ["<'α, T, 'β>", [{ name: 'T' }]],
    [
      "<'a, T, const C: char = 'x'>",
      [{ name: 'T' }, { name: 'C', bound: 'char', defaultType: "'x'" }],
    ],
    ["<T extends 'a, b' | 'c', U>", [{ name: 'T', bound: "'a, b' | 'c'" }, { name: 'U' }]],
  ])('parses %s', (text, expected) => {
    expect(parseTypeParameterList(text)).toEqual(expected);
  });

  it.each([
    ['a non-generic declaration has no list', 'Plain'],
    ['an EMPTY list is not a parameter list — this is a C++ FULL specialization', '<>'],
    ['an unbalanced list yields nothing rather than a partial read', '<T'],
    ['a qualified type has no trailing name', '<ns::Kind>'],
    ['a default does not name a qualified type', '<::ns :: Kind = ns::first>'],
    // Go declares parameters in SQUARE brackets and is served by its own
    // main-thread reader; accepting `[…]` here would read `int[]` as a list.
    ['square brackets are deliberately not a parameter list', '[T any]'],
  ])('returns undefined when %s', (_why, text) => {
    expect(parseTypeParameterList(text)).toBeUndefined();
  });

  it('declines a Rust lifetime rather than inventing a name for it', () => {
    // `'a` declares nothing a member lookup can be performed on. The sibling
    // type parameter in the same list still parses.
    expect(parseTypeParameterList("<'a, T: Repo>")).toEqual([{ name: 'T', bound: 'Repo' }]);
  });
});

it('retains C++ template parameters around comparison operators in defaults', () => {
  const source = `
template<int N, bool Prior = true, bool B = N >= 1, class Lost = int> struct Compared { static constexpr bool value = B; };
template<int N, bool B = N >= 1> constexpr bool compare() { return B; }
template<int N, bool B=N>=1, class Tail=int> constexpr bool compareTail() { return B; }
template<int N, bool B=N>=1, bool C=N>=3, class Tail=int> struct Twice { static constexpr bool value = B && C; };
template<int N, bool B = (N >= 1), class Kept = int> struct Grouped {};
template<int N, bool B = N <= 1, class Tail = int> struct AtMost { static constexpr bool value = B; };
template<int N, bool B = N<=1, class Tail = int> constexpr bool atMost() { return B; }
struct Rank { int value; constexpr int operator<=>(Rank other) const { return value - other.value; } };
template<int N, int Order = Rank{N}<=>Rank{1}, class Tail = int> struct Ordered { static constexpr int value = Order; };
static_assert(AtMost<0>::value && !atMost<2>() && Ordered<0>::value == -1);
static_assert(!Compared<-1>::value && !compare<-1>() && static_cast<bool>(-1));
static_assert(compareTail<1>() && !Twice<2>::value && Twice<3>::value);
`;
  const parsed = extractParsedFile(cppProvider, source, 'defaults.cpp')!;
  const parameters = (name: string) => {
    const defs = parsed.localDefs.filter((def) => def.qualifiedName === name);
    expect(defs.length).toBeGreaterThan(0);
    return defs.map((def) => def.typeParameters);
  };
  for (const list of parameters('Compared')) {
    expect(list).toEqual([
      { name: 'N' },
      { name: 'Prior', defaultType: 'true' },
      { name: 'B', defaultType: 'N >= 1' },
      { name: 'Lost', defaultType: 'int' },
    ]);
  }
  for (const list of parameters('compare')) {
    expect(list).toEqual([{ name: 'N' }, { name: 'B', defaultType: 'N >= 1' }]);
  }
  for (const list of parameters('compareTail')) {
    expect(list).toEqual([
      { name: 'N' },
      { name: 'B', defaultType: 'N>=1' },
      { name: 'Tail', defaultType: 'int' },
    ]);
  }
  for (const list of parameters('Twice')) {
    expect(list).toEqual([
      { name: 'N' },
      { name: 'B', defaultType: 'N>=1' },
      { name: 'C', defaultType: 'N>=3' },
      { name: 'Tail', defaultType: 'int' },
    ]);
  }
  for (const [name, formal, defaultType] of [
    ['AtMost', 'B', 'N <= 1'],
    ['atMost', 'B', 'N<=1'],
    ['Ordered', 'Order', 'Rank{N}<=>Rank{1}'],
  ] as const) {
    for (const list of parameters(name)) {
      expect(list).toEqual([
        { name: 'N' },
        { name: formal, defaultType },
        { name: 'Tail', defaultType: 'int' },
      ]);
    }
  }
  for (const list of parameters('Grouped')) {
    expect(list).toEqual([
      { name: 'N' },
      { name: 'B', defaultType: '(N >= 1)' },
      { name: 'Kept', defaultType: 'int' },
    ]);
  }
});

it.each(['N>=', 'N>=1+', 'N >= 1 class MissingComma'])(
  'retains the verified prefix when the recovered default is invalid: %s',
  (expression) => {
    const source = `template<int N, bool B=${expression}, class T=int> struct Bad {};`;
    const parsed = extractParsedFile(cppProvider, source, 'bad.cpp')!;
    const declarations = parsed.localDefs.filter((def) => def.qualifiedName === 'Bad');
    expect(declarations.length).toBeGreaterThan(0);
    for (const declaration of declarations) {
      expect(declaration.typeParameters).toEqual([{ name: 'N' }, { name: 'B' }]);
    }
  },
);

describe('C++ specialization discriminator (#2833 Gap A input)', () => {
  const SOURCE = `template <class T> struct Vec { T* data; };
template <> struct Vec<bool> { int bits; };
template <class T> struct Vec<T*> { T* p; };
`;

  /** The distinct `Vec` shapes, deduped by def id — the C++ query matches a
   *  templated struct through both its standalone and its `template_declaration`
   *  pattern, so each declaration mints two defs under one id. */
  function vecShapes(): { templateArguments?: string[]; typeParameters?: unknown }[] {
    const parsed = extractParsedFile(cppProvider, SOURCE, 'vec.cpp');
    expect(parsed).toBeDefined();
    const byId = new Map<string, SymbolDefinition>();
    for (const def of parsed!.localDefs) {
      if (def.qualifiedName === 'Vec' && !byId.has(def.nodeId)) byId.set(def.nodeId, def);
    }
    return [...byId.values()].map((def) => ({
      templateArguments: def.templateArguments,
      typeParameters: def.typeParameters,
    }));
  }

  it('tells the primary, the full specialization and the partial apart', () => {
    expect(vecShapes()).toEqual([
      // PRIMARY — written against its parameters, pins no arguments.
      { templateArguments: undefined, typeParameters: [{ name: 'T' }] },
      // FULL specialization — pins arguments, declares NO parameters (`template <>`).
      { templateArguments: ['bool'], typeParameters: undefined },
      // PARTIAL specialization — pins arguments AND declares a parameter. This
      // row is the one that did not exist before #2833: without
      // `typeParameters` it was byte-identical to the full specialization.
      { templateArguments: ['T*'], typeParameters: [{ name: 'T' }] },
    ]);
  });

  it('gives both twins of one declaration the same parameters, whichever wins', () => {
    // `buildDefIndex` is first-write-wins, so if only the `template_declaration`
    // twin carried the parameters, match ORDER would decide whether a templated
    // struct remembers them. The extractor backfills across the twins precisely
    // so this assertion cannot depend on that order.
    const parsed = extractParsedFile(cppProvider, SOURCE, 'vec.cpp');
    const primaries = parsed!.localDefs.filter(
      (def) => def.qualifiedName === 'Vec' && def.templateArguments === undefined,
    );
    expect(primaries.length).toBeGreaterThan(1);
    for (const twin of primaries) expect(twin.typeParameters).toEqual([{ name: 'T' }]);
  });
});
