import { afterEach, describe, expect, it, vi } from 'vitest';
import { swiftMethodConfig } from '../../src/core/ingestion/method-extractors/configs/swift.js';
import { collectSwiftCaptureSideChannel } from '../../src/core/ingestion/languages/swift/name-facts.js';
import { emitSwiftScopeCaptures } from '../../src/core/ingestion/languages/swift/captures.js';
import { extractParsedFile } from '../../src/core/ingestion/scope-extractor-bridge.js';
import { swiftScopeResolver } from '../../src/core/ingestion/languages/swift/scope-resolver.js';
import { isClassLike } from '../../src/core/ingestion/scope-resolution/scope/walkers.js';
import { interpretSwiftTypeBinding } from '../../src/core/ingestion/languages/swift/interpret.js';

describe('Swift additive call captures', () => {
  it('captures each free call and its own arity in an additive expression', () => {
    const captures = emitSwiftScopeCaptures(
      'func run() -> String { return first() + second(value: 7) }',
      'calls.swift',
    );
    expect(
      captures
        .filter((capture) => capture['@reference.call.free'])
        .map((capture) => [capture['@reference.name'].text, capture['@reference.arity'].text])
        .sort(),
    ).toEqual([
      ['first', '0'],
      ['second', '1'],
    ]);
    const calls = captures.filter((capture) => capture['@reference.call.free']);
    expect(calls.map((capture) => capture['@reference.call.free'].text)).toEqual([
      'first()',
      'second(value: 7)',
    ]);
    for (const capture of calls) {
      expect(capture['@reference.call.free'].range.startCol).toBe(
        capture['@reference.name'].range.startCol,
      );
    }
  });

  it('does not reinterpret a parenthesized callable expression as a RHS call', () => {
    const captures = emitSwiftScopeCaptures(
      'func run() -> String { return (first() + second)(value: 7) }',
      'calls.swift',
    );
    expect(
      captures
        .filter((capture) => capture['@reference.call.free'])
        .map((capture) => capture['@reference.name'].text),
    ).toEqual(['first']);
  });
});

describe('Swift subscript receiver chains', () => {
  // Only one unlabeled integer literal proves a subscript selects one element.
  // Every other subscript still mints its chain, marked untypeable (`|~`), so
  // the call stays a recorded unresolved receiver instead of vanishing.
  const chainOf = (statement: string): string | undefined =>
    emitSwiftScopeCaptures(
      `func f(repos: [User], i: Int, byName: [String: User]) {\n    ${statement}\n}`,
      'chain.swift',
    ).find((capture) => capture['@reference.name']?.text === 'save')?.['@reference.receiver-chain']
      ?.text;

  it.each([
    ['repos[0].save()', '2|repos|i'],
    ['repos[0x1].save()', '2|repos|i'],
    ['repos?[0].save()', '2|repos|i'],
    ['repos[i].save()', '2|repos|i|~'],
    ['repos[keyPath: 0].save()', '2|repos|i|~'],
    ['repos[0, 1].save()', '2|repos|i|~'],
    ['repos[-1].save()', '2|repos|i|~'],
    ['byName["a"]?.save()', '2|byName|i|~'],
    ['repos[0..<2].first?.save()', '2|repos|i|ffirst|~'],
  ])('%s mints %s', (statement, chain) => {
    expect(chainOf(statement)).toBe(chain);
  });
});

describe('Swift subscript declarations', () => {
  // #4461: a subscript a plain `x[0]` can select becomes a `subscript` method
  // def, with its return type as the element only when that type is concrete.
  const subscripts = (source: string) =>
    emitSwiftScopeCaptures(source, 'subscripts.swift')
      .filter((capture) => capture['@declaration.name']?.text === 'subscript')
      .map((capture) => ({
        kind: capture['@declaration.method'] === undefined ? 'other' : 'method',
        qualifiedName: capture['@declaration.qualified_name']?.text,
        parameterCount: capture['@declaration.parameter-count']?.text,
        returnType: capture['@declaration.return-type']?.text,
      }));

  it('preserves the access, arity form and operand of each possible overload', () => {
    subscripts(`public struct Payload {}
public class Base { public subscript(_ i: Int) -> Payload { Payload() } }
public final class Table: Base {
    public override subscript(_ i: Int) -> Payload { Payload() }
    private subscript(_ i: Int8, _ extra: Int = 0) -> Payload { Payload() }
    fileprivate subscript(_ i: UInt8, _ tail: Int...) -> Payload { Payload() }
    package subscript(_ i: UInt16) -> Payload { Payload() }
    subscript(_ i: Int = 0, label j: UInt32) -> Payload { Payload() }
}
private typealias Λ = Table
fileprivate struct Hidden {}
`);
    const captured = structuredClone(collectSwiftCaptureSideChannel('subscripts.swift'));
    // The final declaration requires an explicitly labeled argument.
    expect(
      captured?.indexSignatures?.map(({ line, operand, form, access, overrides }) => [
        line,
        operand,
        form,
        access,
        overrides,
      ]),
    ).toEqual([
      [2, 'Int', 'ordinary', 'public', false],
      [4, 'Int', 'ordinary', 'public', true],
      [5, 'Int8', 'defaulted', 'private', false],
      [6, 'UInt8', 'variadic', 'fileprivate', false],
      [7, 'UInt16', 'ordinary', 'package', false],
    ]);
    expect(captured?.indexAliases).toEqual([{ name: 'Λ', of: ['Table'] }]);
    expect(captured?.indexTypeAccess).toEqual([
      [1, 0, 'public'],
      [2, 0, 'public'],
      [3, 0, 'public'],
      [11, 0, 'fileprivate'],
    ]);
  });

  it('keeps the result spelling separate from the constraints on using a getter', () => {
    const methods = subscripts(`struct Payload {}
struct Conditional<T> {
    subscript(_ i: T) -> Payload { Payload() }
    subscript(_ i: Int) -> Payload where T: Equatable { Payload() }
}
actor Actor {
    subscript(_ i: Int) -> Payload { Payload() }
    nonisolated subscript(_ i: Int8) -> Payload { Payload() }
}
struct Effects {
    subscript(_ i: Int) -> Payload { get async throws { Payload() } }
}
@MainActor struct Main { subscript(_ i: Int) -> Payload { Payload() } }
`);
    expect(methods.map((member) => member.returnType)).toEqual(Array(6).fill('Payload'));
    const captured = collectSwiftCaptureSideChannel('subscripts.swift');
    expect(captured?.indexSignatures?.map(({ contextual }) => contextual)).toEqual([
      true,
      true,
      true,
      false,
      true,
      true,
    ]);
  });

  it('records an unlabeled one-parameter instance subscript with its element type', () => {
    expect(subscripts('class Array<T> { subscript(i: Int) -> Address { Address() } }')).toEqual([
      {
        kind: 'method',
        qualifiedName: 'Array.subscript',
        parameterCount: '1',
        returnType: 'Address',
      },
    ]);
    expect(
      subscripts('struct Table { subscript(_ i: Int) -> Cell? { nil } }').map((s) => s.returnType),
    ).toEqual(['Cell?']);
  });

  it('records subscripts in struct, enum and actor bodies, which the grammar parses as class declarations', () => {
    const recorded = subscripts(`struct Table { subscript(_ i: Int) -> Cell { Cell() } }
enum Rows { case only; subscript(_ i: Int) -> Cell { Cell() } }
actor Store { subscript(_ i: Int) -> Cell { Cell() } }
class Größe<T> { subscript(_ i: Int) -> Zähler { Zähler() } }`);
    expect(recorded.map((s) => [s.kind, s.qualifiedName, s.returnType])).toEqual([
      ['method', 'Table.subscript', 'Cell'],
      ['method', 'Rows.subscript', 'Cell'],
      ['method', 'Store.subscript', 'Cell'],
      ['method', 'Größe.subscript', 'Zähler'],
    ]);
  });

  it('skips subscripts a plain index cannot select', () => {
    expect(
      subscripts(`struct S {
    static subscript(i: Int) -> Cell { Cell() }
    class subscript(j: Int) -> Cell { Cell() }
    subscript(key k: Int) -> Cell { Cell() }
    subscript(r: Int, c: Int) -> Cell { Cell() }
}
protocol P { subscript(i: Int) -> Cell { get } }`),
    ).toEqual([]);
  });

  it('keeps static and class subscripts off the instance route, with any other modifiers', () => {
    // The grammar wraps both keywords in `modifiers > property_modifier`, also
    // after `public` or `final`; an instance subscript beside them still counts.
    const recorded = subscripts(`class C {
    public static subscript(i: Int) -> Cell { Cell() }
    final class subscript(j: Int) -> Cell { Cell() }
    static public subscript(k: Int) -> Cell { Cell() }
    public subscript(m: Int) -> Address { Address() }
}
extension C {
    static subscript(n: Int) -> Cell { Cell() }
}`);
    expect(recorded.map((s) => [s.qualifiedName, s.returnType])).toEqual([
      ['C.subscript', 'Address'],
    ]);
  });

  it('leaves out an element type that a use site or an extended type supplies', () => {
    const recorded = subscripts(`struct Box<Element> {
    subscript(i: Int) -> Element { fatalError() }
    subscript(i: Int) -> [Element] { [] }
    subscript<U>(i: U) -> U { fatalError() }
    subscript(i: Int) -> Self { self }
}
struct Plain {}
extension Plain {
    subscript(i: Int) -> Cell { Cell() }
}`);
    expect(recorded.map((s) => [s.qualifiedName, s.returnType])).toEqual([
      ['Box.subscript', undefined],
      ['Box.subscript', undefined],
      ['Box.subscript', undefined],
      ['Box.subscript', undefined],
      ['Plain.subscript', undefined],
    ]);
  });

  it('declares no type for an extension, so `extension Array` cannot shadow the standard Array', () => {
    const parsed = extractParsedFile(
      swiftScopeResolver.languageProvider,
      'extension Array {\n    subscript(keyPath i: Int) -> Int { 0 }\n    func extra() {}\n}\n',
      'Extension.swift',
      () => {},
    );
    expect(parsed).toBeDefined();
    expect(
      parsed?.localDefs.filter((def) => isClassLike(def.type)).map((def) => def.qualifiedName),
    ).toEqual([]);
    expect(parsed?.localDefs.map((def) => def.qualifiedName)).toEqual(['Array.extra']);
  });
});

describe('Swift array property bindings', () => {
  // A `[User]` property or local is a type binding with its written spelling,
  // which is what the index step reads for the element (SWIFT-05).
  const typeOf = (declaration: string) =>
    emitSwiftScopeCaptures(`class Holder {\n    ${declaration}\n}`, 'fields.swift').find(
      (capture) =>
        capture['@type-binding.annotation'] !== undefined &&
        capture['@type-binding.name']?.text === 'users',
    )?.['@type-binding.type']?.text;

  it.each([
    ['var users: [User] = []', '[User]'],
    ['var users: [User]', '[User]'],
    ['var users: [User]?', '[User]?'],
    ['let users: [[User]] = []', '[[User]]'],
    ['var users: [String: User] = [:]', undefined],
  ])('%s binds %s', (declaration, type) => {
    expect(typeOf(declaration)).toBe(type);
  });
});

describe('Swift array property type names', () => {
  // `users.append(u)` is `Array.append`: an array-typed property keeps its array
  // type, so only the index step reads the element and no `User` member matches.
  const rawTypeOf = (declaration: string) => {
    const capture = emitSwiftScopeCaptures(
      `class Holder {\n    ${declaration}\n}`,
      'fields.swift',
    ).find(
      (match) =>
        match['@type-binding.annotation'] !== undefined &&
        match['@type-binding.name']?.text === 'users',
    );
    return capture && interpretSwiftTypeBinding(capture)?.rawTypeName;
  };

  it.each([
    ['var users: [User] = []', '[User]'],
    ['var users: [User]?', '[User]'],
    ['var users: User', 'User'],
    ['var users: User?', 'User'],
  ])('%s is named %s', (declaration, rawTypeName) => {
    expect(rawTypeOf(declaration)).toBe(rawTypeName);
  });
});

describe('Swift shadowed array parameter bindings', () => {
  const paramTypeOf = (fnSource: string) => {
    const capture = emitSwiftScopeCaptures(fnSource, 'shadow.swift').find(
      (match) =>
        match['@type-binding.parameter'] !== undefined && match['@type-binding.name']?.text === 'l',
    );
    return capture && interpretSwiftTypeBinding(capture)?.rawTypeName;
  };

  it.each([
    ['func f(_ l: inout [User]) { l.append(User()) }', '[User]'],
    ['func f(_ l: [User]) { _ = l.map { l in l.save() } }', 'User'],
    [
      'func f(_ l: [User], _ o: User?) { switch o { case .some(let l): l.save(); case .none: break } }',
      'User',
    ],
    ['func f(_ l: [User], _ t: (User, Int)) { let (l, _) = t; l.save() }', 'User'],
    ['func f(_ l: [User]) { do { } catch E.x(let l) { l.save() } }', 'User'],
    ['func f(_ l: [User]) { func inner(_ l: User) { l.save() }; l.count }', '[User]'],
    ['func f(_ l: [User]) { let l = User(); l.save() }', 'User'],
    ['func f(_ l: [User]) { for l in l { l.save() } }', 'User'],
    ['func f(_ l: [Address]) { for l in l { l.save() } }', 'Address'],
    ['func f(_ l: [User]) { if let l = l.first { l.save() } }', 'User'],
  ])('%s resolves parameter type %s', (fnSource, expected) => {
    expect(paramTypeOf(fnSource)).toBe(expected);
  });
});

describe('Swift parameter binding spellings', () => {
  // The bound type keeps only the generic's name; the written spelling rides
  // along so the index step can read the element of `Array<User>` (SWIFT-04).
  const bindingOf = (parameter: string) =>
    emitSwiftScopeCaptures(`func f(${parameter}) {\n    _ = 0\n}`, 'params.swift').find(
      (capture) =>
        capture['@type-binding.parameter'] !== undefined &&
        capture['@type-binding.name']?.text === 'repos',
    );

  it.each([
    ['repos: Array<User>', 'Array', 'Array<User>'],
    ['repos: Array<User>?', 'Array', 'Array<User>?'],
    ['repos: User', 'User', undefined],
  ])('%s binds %s with written spelling %s', (parameter, type, written) => {
    const binding = bindingOf(parameter);
    expect(binding?.['@type-binding.type']?.text).toBe(type);
    expect(binding?.['@type-binding.declared-spelling']?.text).toBe(written);
  });
});

describe('Swift parameter binding that is both shadowed and spelled', () => {
  const bindingOf = (body: string) =>
    emitSwiftScopeCaptures(
      `func f(repos: Array<User>?) { ${body} }`,
      'shadowed-generic.swift',
    ).find((capture) => capture['@type-binding.parameter'] !== undefined);

  // A same-name optional unwrap keeps the element; any other rebinding may not.
  it.each([
    ['guard let repos = repos else { return }', true],
    ['guard var repos = repos else { return }', true],
    ['if let repos = repos { _ = repos }', true],
    ['if var repos = repos { _ = repos }', true],
    ['if let repos { _ = repos }', true],
    ['guard let repos else { return }', true],
    ['if let repos = repos, let first = repos.first { _ = first }', true],
    ['if let repos = repos { do { let repos = [Address()]; _ = repos } }', false],
    ['let repos = [Address()]', false],
    ['if let repos = other { _ = repos }', false],
    ['if let repos: [Address] = other { _ = repos }', false],
    ['if let repos = repos.map { $0 } { _ = repos }', false],
    ['for repos in other { _ = repos }', false],
    ['if case .some(let repos) = other { _ = repos }', false],
    ['let (repos, _) = pair', false],
    ['other.forEach { repos in _ = repos }', false],
    ['do { try g() } catch E.x(let repos) { _ = repos }', false],
  ])('%s keeps the written spelling: %s (else an opaque one)', (body, kept) => {
    const binding = bindingOf(body);
    expect(binding?.['@type-binding.shadowed']).toBeDefined();
    expect(binding && interpretSwiftTypeBinding(binding)).toEqual({
      boundName: 'repos',
      rawTypeName: 'Array',
      declaredSpelling: kept ? 'Array<User>?' : '?',
      source: 'parameter-annotation',
    });
  });

  it('keeps the spelling on a parameter the body does not rebind', () => {
    const binding = bindingOf('_ = repos');
    expect(binding?.['@type-binding.shadowed']).toBeUndefined();
    expect(binding?.['@type-binding.declared-spelling']?.text).toBe('Array<User>?');
  });
});

describe('Swift rebound parameter spelling beyond Array<T>', () => {
  const declared = (parameter: string, body: string) => {
    const binding = emitSwiftScopeCaptures(
      `func f(${parameter}) { ${body} }`,
      'rebound-spelling.swift',
    ).find((capture) => capture['@type-binding.parameter'] !== undefined);
    return binding?.['@type-binding.declared-spelling']?.text;
  };

  // The reduced name (`Table`) is not what a rebound name holds, so the index
  // step must not read that type's own subscript off it.
  it.each([
    ['t: Table', 'let t = [User]()', '?'],
    ['t: Table?', 'for t in other { _ = t }', '?'],
    ['t: Table', 'guard let t = other else { return }', '?'],
    ['t: Table', '_ = t', undefined],
    ['t: Table?', 'guard let t = t else { return }', 'Table?'],
    // Array sugar is always the standard array, so it keeps its own reading.
    ['l: [User]', 'let l = [Cell]()', undefined],
    ['l: [User]?', 'for l in other { _ = l }', undefined],
  ])('(%s) { %s } hands the index step %s', (parameter, body, expected) => {
    expect(declared(parameter, body)).toBe(expected);
  });
});

it('binds a captured array element only inside the nested pattern body', () => {
  const matches = emitSwiftScopeCaptures(
    'func f(_ xs: [Item]) { func g() { for xs in xs { xs.marker() } }; func h() { xs.marker() } }',
    'nested.swift',
  );
  const local = matches.find((m) => m['@type-binding.pattern']);
  expect(local && interpretSwiftTypeBinding(local)).toMatchObject({
    boundName: 'xs',
    rawTypeName: 'Item',
  });
  const outer = matches.find((m) => m['@type-binding.parameter']);
  expect(outer && interpretSwiftTypeBinding(outer)?.rawTypeName).toBe('[Item]');
});

it('distinguishes a variadic parameter from its element annotation', () => {
  const source = 'struct Item {}\nfunc f(_ repos: Array<Item>...) { _ = repos }';
  const match = emitSwiftScopeCaptures(source, 'variadic.swift').find(
    (capture) => capture['@type-binding.parameter'],
  );
  expect(match && interpretSwiftTypeBinding(match)?.rawTypeName).toBe('[Array<Item>]');
});

it('binds captured tuple, guard and closure names only within their lexical regions', () => {
  const source = `struct Item { func marker() { print("item") } }
func lexical(_ xs: [Item], _ ys: [Item], _ maybe: Item?, _ pair: (Item, Int), _ pairs: [(Item, Int)]) {
    func inferred() {
        let xs = pair.0
        let _: Item = xs
        func masked() { if let xs = maybe { let _: Item = xs } }
        masked()
    }
    func guarded() {
        guard let xs = maybe else { return }
        let _: Item = xs
        func masked() { let xs = pair.0; let _: Item = xs }
        masked()
    }
    func tuple() {
        let (xs, _) = pair
        let _: Item = xs
    }
    func loops() {
        for (xs, _) in pairs {
            let _: Item = xs; xs.marker()
            for (xs, _) in pairs { let _: Item = xs }
        }
        for (xs, ys) in zip(xs, ys) { let _: (Item, Item) = (xs, ys) }
    }
    func choices() {
        switch pair { case let (xs, _): let _: Item = xs }
    }
    func annotated() { let xs: Item = pair.0; let _: Item = xs }
    func constructed() { let xs = Item(); let _: Item = xs }
    func shadowed(_ xs: Item) { if let xs = maybe { let _: Item = xs } }
    func captures() {
        let kept = { [xs] in let _: [Item] = xs }
        let changed = { [xs = pair.0] in let _: Item = xs }
        kept()
        changed()
    }
    func last() { guard let xs = maybe else { return } }
    struct Local {
        func own(_ item: Item?) { if let xs = item { let _: Item = xs } }
    }
    inferred()
    guarded()
    tuple()
    loops()
    choices()
    annotated()
    constructed()
    shadowed(pair.0)
    captures()
    last()
}
lexical([Item()], [Item()], Item(), (Item(), 1), [(Item(), 2)])
`;
  const matches = emitSwiftScopeCaptures(source, 'lexical.swift');
  const blocks = matches.flatMap((m) => {
    const range = m['@scope.block']?.range;
    return range ? [[range.startLine, range.endLine]] : [];
  });
  const patterns = matches.flatMap((m) => {
    const binding = m['@type-binding.pattern'];
    return binding ? [[m['@type-binding.name']?.text, binding.range.startLine]] : [];
  });
  // Each pair gives a binder's first and last line. Inner shadowing, typed
  // locals and the capture that retains xs get their own ordinary lookup.
  expect(blocks).toEqual([
    [4, 8],
    [10, 14],
    [16, 18],
    [20, 23],
    [24, 24],
    [27, 27],
    [34, 34],
  ]);
  expect(patterns).toEqual([
    ['xs', 4],
    ['xs', 10],
    ['xs', 16],
    ['xs', 20],
    ['xs', 24],
    ['ys', 24],
    ['xs', 27],
    ['xs', 34],
  ]);
});

describe('optional named array access within its binding region', () => {
  const markerChains = (program: string) =>
    emitSwiftScopeCaptures(program, 'optional.swift').flatMap((match) =>
      match['@reference.name']?.text === 'marker'
        ? [[match['@reference.name'].range.startLine, match['@reference.receiver-chain']?.text]]
        : [],
    );

  it('accepts guarded, condition-bound, locally rebound and explicitly unwrapped indices', () => {
    const source = `struct Item { func marker() { print("item") } }
func conditions(_ xs: Array<Item>?) {
    if let xs = xs { xs[0].marker() }
    while let xs { xs[0].marker(); break }
    guard let xs else { return }
    xs[0].marker()
}
func local(_ xs: Array<Item>?, _ replacement: [Item]) {
    let xs = replacement
    xs[0].marker()
}
func elements(_ xs: Array<Item?>?) {
    xs?[0]?.marker()
    xs![0]!.marker()
}
conditions([Item()])
local(nil, [Item()])
elements([Item()])
`;
    expect(markerChains(source)).toEqual([
      [3, '2|xs|i'],
      [4, '2|xs|i'],
      [6, '2|xs|i'],
      [10, '2|xs|i'],
      [13, '2|xs|i'],
      [14, '2|xs|i'],
    ]);
  });

  it('records an unresolved step for a missing container or element unwrap', () => {
    const source = `struct Item { func marker() {} }
func missingContainer(_ xs: Array<Item>?) { xs[0].marker() }
func missingElement(_ xs: Array<Item?>) { xs[0].marker() }
`;
    expect(markerChains(source)).toEqual([
      [2, '2|xs|i|~'],
      [3, '2|xs|i|~'],
    ]);
  });

  it(
    'rejects unwrapped sugar optional elements and keeps chained/force-unwrapped forms (#4527)',
    () => {
    const source = `struct Item {
    var prop: Item? { nil }
    func marker() {}
}
func n3(_ xs: [Item?]) { xs[0].marker() }
func v1(_ xs: [Item?]) { xs[0]?.marker() }
func v2(_ ys: [Item]?) { ys?[0].marker() }
func v3(_ xs: [Item?]) { xs[0]!.marker() }
func n4(_ xs: [Optional<Item>]) { xs[0].marker() }
func n5(_ ys: [Item]?) { ys[0].marker() }
func n6(_ xs: [Item?]) { xs[0].prop?.marker() }
func localOpt() {
    let ls: [Item?] = []
    ls[0].marker()
    ls[0]?.marker()
}
func shadowedLoopAndIf(_ xs: [Item?], _ other: [[Item]]) {
    for xs in other { xs[0].marker() }
    if let xs = other.first { xs[0].marker() }
}
`;
    expect(markerChains(source)).toEqual([
      [5, '2|xs|i|~'],
      [6, '2|xs|i'],
      [7, '2|ys|i'],
      [8, '2|xs|i'],
      [9, '2|xs|i|~'],
      [10, '2|ys|i|~'],
      [11, '2|xs|i|fprop|~'],
      [14, '2|ls|i|~'],
      [15, '2|ls|i'],
      [18, '2|xs|i'],
      [19, '2|xs|i'],
    ]);
  });

  it('handles parenthesized postfix unwraps, condition-list bindings, closure/switch shadows, paired declarators, and helper-in-loop (#4535)', () => {
    const source = `struct Item {
    func marker() {}
    func ready() -> Bool { true }
}
enum Box { case some([Item]) }
func reviewPositive(_ xs: [Item?], _ ys: [Item]?, _ rows: [[Item]], _ e: Box) {
    (xs[0])?.marker()
    (xs[0])!.marker()
    if let ys, ys[0].ready() { ys[0].marker() }
    rows.forEach { xs in xs[0].marker() }
    switch e {
    case .some(let xs): xs[0].marker()
    }
    let xs = [Item()], decoy: [Item?] = []
    xs[0].marker()
    decoy[0].marker()
    guard let ys else { return }
    ys[0].marker()
}
func helperInsideLoop(_ xs: Array<Item?>) {
    for _ in [0] {
        xs[0].marker()
        func helper() { let xs = 1; _ = xs }
        helper()
    }
}
func fnElementCallback(_ callbacks: [(Int) -> Item?]) -> Item? {
    callbacks[0](1)
}
`;
    const chains = emitSwiftScopeCaptures(source, 'review.swift').flatMap((match) =>
      match['@reference.name']?.text === 'marker' || match['@reference.name']?.text === 'ready'
        ? [
            [
              match['@reference.name'].range.startLine,
              match['@reference.name'].text,
              match['@reference.receiver-chain']?.text,
            ],
          ]
        : [],
    );
    expect(chains).toEqual([
      [7, 'marker', '2|xs|i'],
      [8, 'marker', '2|xs|i'],
      [9, 'ready', '2|ys|i'],
      [9, 'marker', '2|ys|i'],
      [10, 'marker', '2|xs|i'],
      [12, 'marker', '2|xs|i'],
      [15, 'marker', '2|xs|i'],
      [16, 'marker', '2|decoy|i|~'],
      [18, 'marker', '2|ys|i'],
      [22, 'marker', '2|xs|i|~'],
    ]);
  });

  afterEach(() => vi.restoreAllMocks());

  it('caches per-scope bindings instead of rescanning statements quadratically across N calls', () => {
    const measure = (count: number) => {
      const bodyCalls = Array.from({ length: count }, () => '    xs[0].marker()').join('\n');
      const source = `struct Item { func marker() {} }\nfunc lots(_ xs: [Item]) {\n${bodyCalls}\n}\n`;
      const spy = vi.spyOn(swiftMethodConfig, 'extractParameters');
      const chains = markerChains(source);
      const calls = spy.mock.calls.length;
      spy.mockRestore();
      expect(chains).toHaveLength(count);
      expect(chains.every(([, chain]) => chain === '2|xs|i')).toBe(true);
      return calls;
    };
    expect(measure(320)).toBe(measure(80));
  });
});
