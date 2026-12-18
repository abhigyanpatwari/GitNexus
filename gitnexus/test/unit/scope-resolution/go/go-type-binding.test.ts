import { describe, expect, it } from 'vitest';
import type { TypeRef } from 'gitnexus-shared';
import {
  synthesizeGoReceiverBinding,
  synthesizeGoTypeBindings,
  emitGoScopeCaptures,
  interpretGoTypeBinding,
  normalizeGoTypeName,
} from '../../../../src/core/ingestion/languages/go/index.js';
import { getGoParser } from '../../../../src/core/ingestion/languages/go/query.js';
import {
  canonicalGoTypeSpelling,
  goMapValueType,
  goQualifiedTypeLookupSpelling,
} from '../../../../src/core/ingestion/languages/go/interpret.js';

it.each(['/* ] */ string', 'string /* [ */', '// key\nstring'])(
  'checks the key under map comments in %s',
  (key) => {
    const map = 'map[' + key + ']Item';
    expect(goMapValueType(map, (type) => type === 'string')).toBe('Item');
    expect(goMapValueType(map, (type) => type !== 'string')).toBeUndefined();
  },
);

describe('Go receiver binding', () => {
  it.each(['struct { A [2]other.T }', 'struct /* note */ { A [2]other.T }'])(
    'preserves the complete anonymous type %s',
    (type) => {
      const field = emitGoScopeCaptures(
        'package p\ntype S struct { Info ' + type + ' }',
        'fields.go',
      ).find((m) => m['@type-binding.field'] && m['@type-binding.name']?.text === 'Info');
      expect(field && interpretGoTypeBinding(field)?.rawTypeName).toBe(type);
    },
  );

  it('captures the non-blank declaration in either position of a range clause', () => {
    const source = `package p
func f(xs []int) {
    for _, v := range xs { _ = v }
    for i, _ := range xs { _ = i }
}`;
    const names = emitGoScopeCaptures(source, 'range.go')
      .filter((m) => m['@declaration.variable'])
      .map((m) => m['@declaration.name']?.text);
    expect(names).toEqual(['v', 'i']);
  });

  it('keeps the declared field type and its package as an explicit annotation', () => {
    const field = emitGoScopeCaptures(
      'package p\ntype S struct { Item other.T }',
      'fields.go',
    ).find((m) => m['@type-binding.field']);
    expect(field && interpretGoTypeBinding(field)).toEqual({
      boundName: 'Item',
      rawTypeName: 'other.T',
      source: 'annotation',
    });
  });

  it('does not infer a member access for an unfinished selector', () => {
    const captures = emitGoScopeCaptures('package p\nfunc f(){ value := data. }', 'editing.go');
    expect(captures.some((m) => m['@type-binding.member-access'])).toBe(false);
  });

  it('synthesizes receiver type binding for method', () => {
    const src = 'package main\ntype User struct{}\nfunc (u *User) Save() {}';
    const tree = getGoParser().parse(src);
    const methodNode = tree.rootNode.descendantsOfType('method_declaration')[0];
    const result = synthesizeGoReceiverBinding(methodNode as any)!;
    expect(result['@type-binding.self']).toBeDefined();
    expect(result['@type-binding.name']!.text).toBe('u');
    expect(result['@type-binding.type']!.text).toBe('*User');
    const parsed = interpretGoTypeBinding(result);
    expect(parsed?.rawTypeName).toBe('*User');
  });

  it('returns null for free function', () => {
    const src = 'package main\nfunc Save() {}';
    const tree = getGoParser().parse(src);
    const fnNode = tree.rootNode.descendantsOfType('function_declaration')[0];
    expect(synthesizeGoReceiverBinding(fnNode as any)).toBeNull();
  });
});

describe('Go type binding synthesis — 7 patterns', () => {
  it('synthesizes new() type binding', () => {
    const src = 'package main\nfunc main() {\n  user := new(User)\n}';
    const tree = getGoParser().parse(src);
    const matches = synthesizeGoTypeBindings(tree.rootNode as any);
    expect(matches.length).toBeGreaterThanOrEqual(1);
    const newMatch = matches.find((m) => m['@type-binding.new']);
    expect(newMatch?.['@type-binding.name']?.text).toBe('user');
    expect(newMatch?.['@type-binding.type']?.text).toBe('User');
    const parsed = interpretGoTypeBinding(newMatch!);
    expect(parsed?.rawTypeName).toBe('User');
  });

  it('synthesizes make([]T) type binding', () => {
    const src = 'package main\nfunc main() {\n  sl := make([]User, 0)\n}';
    const tree = getGoParser().parse(src);
    const matches = synthesizeGoTypeBindings(tree.rootNode as any);
    const makeMatch = matches.find((m) => m['@type-binding.make']);
    expect(makeMatch?.['@type-binding.name']?.text).toBe('sl');
    expect(makeMatch?.['@type-binding.type']?.text).toBe('[]User');
    expect(interpretGoTypeBinding(makeMatch ?? {})?.rawTypeName).toBe('User');
  });

  it('synthesizes make(map[K]V) type binding', () => {
    const src = 'package main\nfunc main() {\n  m := make(map[string]User)\n}';
    const tree = getGoParser().parse(src);
    const matches = synthesizeGoTypeBindings(tree.rootNode as any);
    const makeMatch = matches.find((m) => m['@type-binding.make']);
    expect(makeMatch?.['@type-binding.name']?.text).toBe('m');
    expect(makeMatch?.['@type-binding.type']?.text).toBe('map[string]User');
    expect(interpretGoTypeBinding(makeMatch ?? {})?.rawTypeName).toBe('User');
  });

  it('supplements qualified type constructor: pkg.Foo{}', () => {
    const src = 'package main\nfunc main() {\n  u := models.User{}\n}';
    const matches = emitGoScopeCaptures(src, 'main.go');
    const qMatch = matches.find(
      (m) => m['@type-binding.constructor'] && m['@type-binding.type']?.text === 'models.User',
    );
    expect(qMatch).toBeDefined();
  });

  it('captures the interface annotation and the concrete initializer separately', () => {
    const src = `package main
type Repository interface{ Save(User) error }
type User struct{}
type SqlRepository struct{}
func main() {
  var repo Repository = SqlRepository{}
  _ = repo
}`;
    const matches = emitGoScopeCaptures(src, 'main.go');
    const concreteMatch = matches.find(
      (m) =>
        m['@type-binding.constructor'] !== undefined &&
        m['@type-binding.name']?.text === 'repo' &&
        m['@type-binding.type']?.text === 'SqlRepository',
    );
    expect(concreteMatch).toBeDefined();
    const annotation = matches.find(
      (m) => m['@type-binding.assignment'] && m['@type-binding.name']?.text === 'repo',
    );
    expect(annotation && interpretGoTypeBinding(annotation)).toEqual({
      boundName: 'repo',
      rawTypeName: 'Repository',
      source: 'annotation',
    });
  });

  it('distinguishes a typed constant from an inferred copy', () => {
    const matches = emitGoScopeCaptures(
      'package p\nconst Initial Level = 2\nfunc f(){ copy := Initial }',
      'level.go',
    );
    const bindings = matches.map(interpretGoTypeBinding).filter(Boolean);
    expect(bindings).toContainEqual({
      boundName: 'Initial',
      rawTypeName: 'Level',
      source: 'annotation',
    });
    expect(bindings).toContainEqual({
      boundName: 'copy',
      rawTypeName: 'Initial',
      source: 'assignment-inferred',
    });
  });

  it('preserves pkg.Type qualifier for var-spec composite literal constructors', () => {
    const src = `package main
func main() {
  var saver api.Saver = store.GoodStore{}
  _ = saver
}`;
    const matches = emitGoScopeCaptures(src, 'main.go');
    const qMatch = matches.find(
      (m) =>
        m['@type-binding.constructor'] !== undefined &&
        m['@type-binding.name']?.text === 'saver' &&
        m['@type-binding.type']?.text === 'store.GoodStore',
    );
    expect(qMatch).toBeDefined();
    if (!qMatch) return;
    expect(interpretGoTypeBinding(qMatch)).toEqual({
      boundName: 'saver',
      rawTypeName: 'GoodStore',
      source: 'constructor-inferred',
    });
  });

  it('synthesizes member-access bindings for short var and untyped var selector chains', () => {
    const src = `package main
func main() {
  addr := user.Address
  var city = user.Address.City
  _ = addr
  _ = city
}`;
    const matches = emitGoScopeCaptures(src, 'main.go');
    const memberBindings = matches
      .filter((m) => m['@type-binding.member-access'] !== undefined)
      .map((m) => interpretGoTypeBinding(m));
    expect(memberBindings).toEqual([
      { boundName: 'city', rawTypeName: 'user.Address.City', source: 'assignment-inferred' },
      { boundName: 'addr', rawTypeName: 'user.Address', source: 'assignment-inferred' },
    ]);
  });

  it('supplements generic type constructor: Box[User]{}', () => {
    const src = `package main
type User struct{}
type Box[T any] struct{}
func main() {
  b := Box[User]{}
  p := &Box[User]{}
}`;
    const matches = emitGoScopeCaptures(src, 'main.go');
    const constructorRefs = matches
      .filter((m) => m['@reference.call.constructor'])
      .map((m) => m['@reference.name']?.text);
    const constructorBindings = matches
      .filter((m) => m['@type-binding.constructor'])
      .map((m) => ({
        name: m['@type-binding.name']?.text,
        type: m['@type-binding.type']?.text,
      }));

    expect(constructorRefs).toEqual(['Box', 'Box']);
    expect(constructorBindings).toContainEqual({ name: 'b', type: 'Box' });
    expect(constructorBindings).toContainEqual({ name: 'p', type: 'Box' });
  });

  it('keeps multi-assignment constructor bindings aligned with RHS positions', () => {
    const src = 'package main\nfunc main() {\n  a, b := 42, X{}\n}';
    const bindings = emitGoScopeCaptures(src, 'main.go')
      .filter((m) => m['@type-binding.name'] !== undefined)
      .map((m) => ({
        name: m['@type-binding.name']!.text,
        type: m['@type-binding.type']!.text,
      }));

    expect(bindings).toContainEqual({ name: 'b', type: 'X' });
    expect(bindings).not.toContainEqual({ name: 'a', type: 'X' });
  });

  it('interprets assertion type binding', () => {
    const result = interpretGoTypeBinding({
      '@type-binding.assertion': {
        name: '@type-binding.assertion',
        text: 's.(User)',
        range: { startLine: 1, startCol: 1, endLine: 1, endCol: 5 },
      },
      '@type-binding.name': {
        name: '@type-binding.name',
        text: 'user',
        range: { startLine: 1, startCol: 1, endLine: 1, endCol: 5 },
      },
      '@type-binding.type': {
        name: '@type-binding.type',
        text: 'User',
        range: { startLine: 1, startCol: 10, endLine: 1, endCol: 14 },
      },
    });
    expect(result?.rawTypeName).toBe('User');
    expect(result?.source).toBe('annotation');
  });

  it('normalizes pointer, slice, map, qualified, generic type names', () => {
    expect(normalizeGoTypeName('*User')).toBe('User');
    expect(normalizeGoTypeName('[]string')).toBe('string');
    expect(normalizeGoTypeName('[]*User')).toBe('User');
    expect(normalizeGoTypeName('[3]User')).toBe('User');
    expect(normalizeGoTypeName('[3]*User')).toBe('User');
    expect(normalizeGoTypeName('map[string]int')).toBe('int');
    expect(normalizeGoTypeName('chan int')).toBe('int');
    expect(normalizeGoTypeName('func() error')).toBe('error');
    expect(normalizeGoTypeName('models.User')).toBe('User');
    expect(normalizeGoTypeName('List[User]')).toBe('List');
    // A bracketed map key ends at its balancing `]` (#4483).
    expect(normalizeGoTypeName('map[Box[int]]User')).toBe('User');
    expect(normalizeGoTypeName('map[[2]int]*models.User')).toBe('User');
    // A bracket inside a string in the key's array length is not the key's end.
    expect(normalizeGoTypeName('map[[len("]")]int]*models.User')).toBe('User');
    expect(normalizeGoTypeName('map[[len(`]`)]int]User')).toBe('User');
    expect(normalizeGoTypeName('map[map[string]int]User')).toBe('User');
    // A raw string in the value's array length may span lines.
    expect(normalizeGoTypeName('map[int][len(`a\nb`)]User')).toBe('User');
  });

  it('captures and normalizes fixed-array parameter type bindings', () => {
    const src = 'package main\ntype User struct{}\nfunc Save(xs [3]User) {}';
    const binding = emitGoScopeCaptures(src, 'main.go').find(
      (m) => m['@type-binding.parameter'] && m['@type-binding.name']?.text === 'xs',
    );

    expect(binding?.['@type-binding.type']?.text).toBe('[3]User');
    const parsed = interpretGoTypeBinding(binding!);
    expect(parsed).toEqual({
      boundName: 'xs',
      rawTypeName: 'User',
      source: 'parameter-annotation',
    });
  });

  it('captures and normalizes fixed-array return type bindings', () => {
    const src = 'package main\ntype User struct{}\nfunc Load() [3]User { return [3]User{} }';
    const binding = emitGoScopeCaptures(src, 'main.go').find(
      (m) => m['@type-binding.return'] && m['@type-binding.name']?.text === 'Load',
    );

    expect(binding?.['@type-binding.type']?.text).toBe('[3]User');
    const parsed = interpretGoTypeBinding(binding!);
    expect(parsed).toEqual({
      boundName: 'Load',
      rawTypeName: 'User',
      source: 'return-annotation',
    });
  });

  it('captures and normalizes generic and channel parameter type bindings', () => {
    const src = `package main
type User struct{}
type Box[T any] struct{}
func Process(b Box[int], recv chan *User, send chan<- *User) {}`;
    const parsed = emitGoScopeCaptures(src, 'main.go')
      .filter((m) => m['@type-binding.parameter'])
      .map((m) => interpretGoTypeBinding(m));

    expect(parsed).toContainEqual({
      boundName: 'b',
      rawTypeName: 'Box',
      source: 'parameter-annotation',
    });
    expect(parsed).toContainEqual({
      boundName: 'recv',
      rawTypeName: 'User',
      source: 'parameter-annotation',
    });
    expect(parsed).toContainEqual({
      boundName: 'send',
      rawTypeName: 'User',
      source: 'parameter-annotation',
    });
  });

  it('documents dormant anonymous interface and multi-return function parameter bindings', () => {
    const src = `package main
func Use(cb func() (int, error), v interface{ Foo() }) {}`;
    const parsed = emitGoScopeCaptures(src, 'main.go')
      .filter((m) => m['@type-binding.parameter'])
      .map((m) => interpretGoTypeBinding(m));

    expect(parsed).toContainEqual({
      boundName: 'cb',
      rawTypeName: '(int, error)',
      source: 'parameter-annotation',
    });
    expect(parsed).toContainEqual({
      boundName: 'v',
      rawTypeName: 'interface{ Foo() }',
      source: 'parameter-annotation',
    });
  });

  it('reads a type written with spaces gofmt drops as gofmt spells it (#4483)', () => {
    const src = `package main
type Key struct{}
type User struct{}
func Spaced(mm map [Key] User, xs [ ]User, in <- chan User, out chan <- *User, p * User) {}`;
    const parsed = emitGoScopeCaptures(src, 'main.go')
      .filter((m) => m['@type-binding.parameter'])
      .map((m) => interpretGoTypeBinding(m));

    expect(parsed).toEqual([
      {
        boundName: 'mm',
        rawTypeName: 'User',
        declaredSpelling: 'map[Key]User',
        source: 'parameter-annotation',
      },
      {
        boundName: 'xs',
        rawTypeName: 'User',
        declaredSpelling: '[]User',
        source: 'parameter-annotation',
      },
      {
        boundName: 'in',
        rawTypeName: 'User',
        declaredSpelling: '<-chan User',
        source: 'parameter-annotation',
      },
      {
        boundName: 'out',
        rawTypeName: 'User',
        declaredSpelling: 'chan<- *User',
        source: 'parameter-annotation',
      },
      {
        boundName: 'p',
        rawTypeName: 'User',
        declaredSpelling: '*User',
        source: 'parameter-annotation',
      },
    ]);
  });
});

describe('canonicalGoTypeSpelling (#4483)', () => {
  it.each([
    'User',
    'map[string]User',
    'map[Box[int]]User',
    '[]*User',
    '[3]User',
    '[...]User',
    '*models.User',
    'chan User',
    'chan *User',
    'chan []User',
    'chan<- *User',
    '<-chan User',
    'chan (<-chan int)',
    'func() error',
    'func() (int, error)',
    'func(a, b []User) []User',
    'func(xs ...int)',
    'Box[int, string]',
    'interface{}',
    'interface{ Foo() }',
    'interface{ Foo(); Bar() }',
    'struct{ x Box[int] }',
    '(*User, error)',
  ])('leaves the gofmt spelling %s unchanged', (spelling) => {
    expect(canonicalGoTypeSpelling(spelling)).toBe(spelling);
  });

  it.each<[string, string]>([
    ['map [string]User', 'map[string]User'],
    ['map [ Key ] Val', 'map[Key]Val'],
    ['func(a Box [int])', 'func(a Box[int])'],
    ['func(a Box [int], b [ ]User)', 'func(a Box[int], b []User)'],
    ['struct{ x Pair [K, V] }', 'struct{ x Pair[K, V] }'],
    ['map[ Box [int] ]Val', 'map[Box[int]]Val'],
    ['[ ]User', '[]User'],
    ['[ 3 ] User', '[3]User'],
    ['[ ... ]User', '[...]User'],
    ['* models . User', '*models.User'],
    ['<- chan User', '<-chan User'],
    ['chan <- User', 'chan<- User'],
    ['chan<-User', 'chan<- User'],
    ['chan*User', 'chan *User'],
    ['chan  \t[]User', 'chan []User'],
    ['func (a int) error', 'func(a int) error'],
    ['func( a , b int )  error', 'func(a, b int) error'],
    ['func(m map [K]V)', 'func(m map[K]V)'],
    ['Box [int]', 'Box[int]'],
    ['interface { }', 'interface{}'],
    ['struct {\n\tx int\n}', 'struct{ x int }'],
    ['( *User , error )', '(*User, error)'],
    ['map[ [len("a  b")]int ]V', 'map[[len("a  b")]int]V'],
    ['[len(`x  ]`)] User', '[len(`x  ]`)]User'],
    ['X𐐀chan [T]', 'X𐐀chan[T]'],
    ['func(a Box [[len("]")]int])', 'func(a Box[[len("]")]int])'],
  ])('spells %j as gofmt does', (written, canonical) => {
    expect(canonicalGoTypeSpelling(written)).toBe(canonical);
  });
});

describe('Go type binding — null guard (#1346, #1366)', () => {
  it('does not crash on make(chan T) — channel_type has no matching child', () => {
    const src = 'package main\nfunc main() {\n  ch := make(chan int)\n}';
    const tree = getGoParser().parse(src);
    // Before fix: .find() returned undefined, checked with !== null, crashed
    // accessing .type on undefined.
    const matches = synthesizeGoTypeBindings(tree.rootNode as any);
    // make(chan T) is not handled (V1 limitation) — should produce no crash
    // and no make-binding, not crash the pipeline.
    const makeMatch = matches.find((m) => m['@type-binding.make']);
    expect(makeMatch).toBeUndefined();
  });

  it('does not crash on new() with no type arguments', () => {
    const src = 'package main\nfunc main() {\n  x := new(complex128)\n  _ = x\n}';
    const tree = getGoParser().parse(src);
    // complex128 is a builtin type_identifier — this should work normally,
    // but tests the path where .find() must not return undefined unchecked.
    const matches = synthesizeGoTypeBindings(tree.rootNode as any);
    const newMatch = matches.find((m) => m['@type-binding.new']);
    expect(newMatch).toBeDefined();
    expect(newMatch?.['@type-binding.type']?.text).toBe('complex128');
  });

  it('does not crash on make with only generic type arguments', () => {
    const src = 'package main\nfunc main() {\n  ch := make(chan *User)\n}';
    const tree = getGoParser().parse(src);
    // chan *User: sliceOrMap is undefined (channel_type not in ['slice_type','map_type'])
    const matches = synthesizeGoTypeBindings(tree.rootNode as any);
    expect(matches.find((m) => m['@type-binding.make'])).toBeUndefined();
  });

  it('does not crash on composite literal with embedded struct', () => {
    const src = `package main
type Base struct{ ID int }
type User struct{ Base }
func main() { u := User{Base: Base{ID: 1}} }`;
    const matches = emitGoScopeCaptures(src, 'main.go');
    // Should produce captures without crashing
    expect(matches.length).toBeGreaterThan(0);
  });

  it('does not crash on short var decl with function call (no typeBinding)', () => {
    const src = 'package main\nfunc main() {\n  result := DoSomething()\n}';
    const tree = getGoParser().parse(src);
    // RHS is a call_expression with no new/make — no typeBinding expected
    const matches = synthesizeGoTypeBindings(tree.rootNode as any);
    // Should not crash; may or may not produce bindings depending on the call
    expect(Array.isArray(matches)).toBe(true);
  });
});

describe('goQualifiedTypeLookupSpelling', () => {
  /** A field or parameter TypeRef as the scope extractor builds one: the
   *  written type kept as `declaredSpelling`, `rawName` normalized from it. */
  const writtenAs = (written: string): TypeRef => ({
    rawName: normalizeGoTypeName(written),
    declaredSpelling: written,
    declaredAtScope: 'scope:test',
    source: 'parameter-annotation',
  });

  it.each<[string, string | null | undefined]>([
    ['models.User', 'models.User'],
    ['*models.User', 'models.User'],
    ['[]*models.User', null],
    ['map[string]*models.User', null],
    ['chan models.User', null],
    ['func() *models.User', null],
    ['models.Box[int]', 'models.Box'],
    ['[4]models.User', null],
    ['*User', undefined],
    ['[]User', null],
    ['interface{ Save() }', undefined],
    ['a.b.User', undefined],
  ])('identifies the direct method owner for %s', (written, expected) => {
    expect(goQualifiedTypeLookupSpelling(writtenAs(written))).toBe(expected);
  });

  // A return type keeps its qualifier in `rawName`, and a TypeRef with no
  // written spelling had nothing normalized away.
  it.each<[string, TypeRef]>([
    [
      'a return type',
      {
        rawName: 'models.User',
        declaredSpelling: '*models.User',
        declaredAtScope: 'scope:test',
        source: 'return-annotation',
      },
    ],
    [
      'no written spelling',
      { rawName: 'User', declaredAtScope: 'scope:test', source: 'parameter-annotation' },
    ],
    // A chain step replaced the type (`u *models.User` landed on a package-level
    // `User *auth.Principal`) but kept the binding's own spelling.
    [
      'a spelling that does not qualify rawName',
      {
        rawName: 'Principal',
        declaredSpelling: '*models.User',
        declaredAtScope: 'scope:test',
        source: 'parameter-annotation',
      },
    ],
  ])('declines %s', (_label, typeRef) => {
    expect(goQualifiedTypeLookupSpelling(typeRef)).toBeUndefined();
  });
});
