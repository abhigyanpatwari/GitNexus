import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { swiftMethodConfig } from '../../src/core/ingestion/method-extractors/configs/swift.js';
import { collectSwiftCaptureSideChannel } from '../../src/core/ingestion/languages/swift/name-facts.js';
import { emitSwiftScopeCaptures } from '../../src/core/ingestion/languages/swift/captures.js';
import { extractParsedFile } from '../../src/core/ingestion/scope-extractor-bridge.js';
import { swiftScopeResolver } from '../../src/core/ingestion/languages/swift/scope-resolver.js';
import { isClassLike } from '../../src/core/ingestion/scope-resolution/scope/walkers.js';
import { interpretSwiftTypeBinding } from '../../src/core/ingestion/languages/swift/interpret.js';
import { decodeReceiverChain } from '../../src/core/ingestion/utils/receiver-chain-codec.js';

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

  it('keeps the receiver and source span of each member call in a sum', () => {
    const captures = emitSwiftScopeCaptures(
      'func run() -> Int { left.load() + right.load(1) + third.load() }',
      'sum.swift',
    );
    const calls = captures.filter((capture) => capture['@reference.call.member']);
    expect(
      calls.map((capture) => [
        capture['@reference.receiver'].text,
        capture['@reference.call.member'].text,
        capture['@reference.arity'].text,
      ]),
    ).toEqual([
      ['left', 'left.load()', '0'],
      ['right', 'right.load(1)', '1'],
      ['third', 'third.load()', '0'],
    ]);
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
  it.each([
    ['[User]', 'make()[0].save()', 'Int:0:0'],
    ['[User?]', 'make()[0]?.save()', 'Int:0:1'],
    ['[User?]?', 'make()?[0]?.save()', 'Int:1:1'],
  ])('preserves index and unwrap evidence for %s returned by a function', (result, call, value) => {
    const captures = emitSwiftScopeCaptures(
      `func make() -> ${result} { [] }\nfunc run() { ${call} }`,
      'chain.swift',
    );
    const member = captures.find((match) => match['@reference.name']?.text === 'save');
    expect(decodeReceiverChain(member?.['@reference.receiver-chain']?.text)).toEqual({
      baseReceiverName: 'make',
      steps: [{ kind: 'index', operand: { kind: 'literal', value } }],
      truncated: false,
    });
  });

  // Only one unlabeled integer literal proves a subscript selects one element.
  // Every other subscript still mints its chain, marked untypeable (`|~`), so
  // the call stays a recorded unresolved receiver instead of vanishing.
  const chainOf = (statement: string): string | undefined =>
    emitSwiftScopeCaptures(
      `func f(repos: [User], maybe: [User]?, i: Int, byName: [String: User]) {\n    ${statement}\n}`,
      'chain.swift',
    ).find((capture) => capture['@reference.name']?.text === 'save')?.['@reference.receiver-chain']
      ?.text;

  it.each([
    ['repos[0].save()', '3|repos|i'],
    ['repos[0x1].save()', '3|repos|i'],
    ['maybe?[0].save()', '3|maybe|i'],
    ['repos?[0].save()', '3|repos|i|~'],
    ['repos[i].save()', '3|repos|i|~'],
    ['repos[keyPath: 0].save()', '3|repos|i|~'],
    ['repos[0, 1].save()', '3|repos|i|~'],
    ['repos[-1].save()', '3|repos|i|~'],
    ['byName["a"]?.save()', '3|byName|i|~'],
    ['repos[0..<2].first?.save()', '3|repos|i|ffirst|~'],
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

  it('binds one unlabeled operand in source order when earlier parameters have defaults', () => {
    subscripts(`struct Payload {}
struct Grid {
  subscript(_ first: Int = 0, _ required: Int8) -> Payload { Payload() }
  subscript(label first: Int = 0, _ required: Int8) -> Payload { Payload() }
}`);
    const captured = collectSwiftCaptureSideChannel('subscripts.swift');
    expect(captured?.indexSignatures?.map(({ line, operand }) => [line, operand])).toEqual([
      [4, 'Int8'],
    ]);
  });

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
    ['func f(_ l: [User]) { _ = l.map { l in l.save() } }', '[User]'],
    [
      'func f(_ l: [User], _ o: User?) { switch o { case .some(let l): l.save(); case .none: break } }',
      '[User]',
    ],
    ['func f(_ l: [User], _ t: (User, Int)) { let (l, _) = t; l.save() }', '[User]'],
    ['func f(_ l: [User]) { do { } catch E.x(let l) { l.save() } }', '[User]'],
    ['func f(_ l: [User]) { func inner(_ l: User) { l.save() }; l.count }', '[User]'],
    ['func f(_ l: [User]) { let l = User(); l.save() }', '[User]'],
    ['func f(_ l: [User]) { for l in l { l.save() } }', '[User]'],
    ['func f(_ l: [Address]) { for l in l { l.save() } }', '[Address]'],
    ['func f(_ l: [User]) { if let l = l.first { l.save() } }', '[User]'],
  ])('%s resolves parameter type %s', (fnSource, expected) => {
    expect(paramTypeOf(fnSource)).toBe(expected);
  });
  it('keeps the enclosing array binding after a map closure reuses its name', () => {
    const source = readFileSync(
      new URL('../fixtures/swift-review-arrays/local-type-boundaries.swift', import.meta.url),
      'utf8',
    );
    const outer = emitSwiftScopeCaptures(source, 'main.swift').find(
      (match) =>
        match['@type-binding.name']?.text === 'items' &&
        match['@type-binding.parameter']?.text.includes('let labels = items.map'),
    );
    expect(outer && interpretSwiftTypeBinding(outer)?.rawTypeName).toBe('[Item]');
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

describe('Swift parameter spelling across lexical rebindings', () => {
  const bindingOf = (body: string) =>
    emitSwiftScopeCaptures(
      `func f(repos: Array<User>?) { ${body} }`,
      'shadowed-generic.swift',
    ).find((capture) => capture['@type-binding.parameter'] !== undefined);

  // Each nested declaration has its own scope. The original annotation survives every form.
  it.each([
    'guard let repos = repos else { return }',
    'guard var repos = repos else { return }',
    'if let repos = repos { _ = repos }',
    'if var repos = repos { _ = repos }',
    'if let repos { _ = repos }',
    'guard let repos else { return }',
    'if let repos = repos, let first = repos.first { _ = first }',
    'if let repos = repos { do { let repos = [Address()]; _ = repos } }',
    'let repos = [Address()]',
    'if let repos = other { _ = repos }',
    'if let repos: [Address] = other { _ = repos }',
    'if let repos = repos.map { $0 } { _ = repos }',
    'for repos in other { _ = repos }',
    'if case .some(let repos) = other { _ = repos }',
    'let (repos, _) = pair',
    'other.forEach { repos in _ = repos }',
    'do { try g() } catch E.x(let repos) { _ = repos }',
  ])('%s preserves the outer parameter annotation', (body) => {
    const binding = bindingOf(body);
    expect(binding?.['@type-binding.shadowed']).toBeUndefined();
    expect(binding && interpretSwiftTypeBinding(binding)).toEqual({
      boundName: 'repos',
      rawTypeName: 'Array',
      declaredSpelling: 'Array<User>?',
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

  // The outer declaration keeps its spelling while lexical bindings handle the local uses.
  it.each([
    ['t: Table', 'let t = [User]()', undefined],
    ['t: Table?', 'for t in other { _ = t }', 'Table?'],
    ['t: Table', 'guard let t = other else { return }', undefined],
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
  // The nested if reads maybe, independently of the local inferred from pair.0.
  const inner = matches.find((m) => m['@type-binding.pattern']?.range.startLine === 6);
  expect(inner?.['@type-binding.type']?.text).toBe('Item');
  expect(blocks).toEqual([
    [4, 8],
    [6, 6],
    [10, 14],
    [12, 12],
    [16, 18],
    [20, 23],
    [24, 24],
    [27, 27],
    [29, 29],
    [30, 30],
    [34, 34],
    [22, 22],
    // The nested function's own nominal parameter shadows the outer array.
    [31, 31],
    [40, 40],
  ]);
  expect(patterns).toEqual([
    ['xs', 4],
    ['xs', 6],
    ['xs', 10],
    ['xs', 12],
    ['xs', 16],
    ['xs', 20],
    ['xs', 24],
    ['ys', 24],
    ['xs', 27],
    ['xs', 34],
    ['xs', 22],
    ['xs', 31],
    ['xs', 40],
  ]);
});

it.each([
  ['xs.first', '@type-binding.pattern', 'Item?'],
  ['ys.last', '@type-binding.pattern', 'Guest?'],
  ['helper.unknown()', '@type-binding.pattern', '?'],
  // A bare call keeps its callee for constructor or factory lookup in the workspace.
  ['unknown()', '@type-binding.constructor', 'unknown'],
])('types a capture-list alias from its initializer %s', (expression, tag, expected) => {
  const source = `func sample(_ xs: [Item], _ ys: [Guest]) {
    let f = { [xs = ${expression}] in _ = xs }
    f()
  }`;
  const captures = emitSwiftScopeCaptures(source, 'captures.swift');
  expect(
    captures
      .filter((m) => m[tag] && m['@type-binding.name']?.text === 'xs')
      .map((m) => m['@type-binding.type']?.text),
  ).toEqual([expected]);
});

it('shadows outer array parameters for direct and effect-wrapped member-call initializers', () => {
  const source = `
struct Item {}
struct Helper {
    func make() -> Item { Item() }
    func tryMake() throws -> Item { Item() }
}
func outer(_ xs: [Item], _ helper: Helper) throws {
    let xs = helper.make()
    let ys = try helper.tryMake()
    _ = xs
    _ = ys
}
func outerTry(_ xs: [Item], _ helper: Helper) throws {
    let xs = try helper.tryMake()
    _ = xs
}
`;
  const matches = emitSwiftScopeCaptures(source, 'member_init.swift');
  const shadowed = matches
    .filter((m) => m['@type-binding.pattern'] !== undefined)
    .map((m) => [
      m['@type-binding.name']?.text,
      m['@type-binding.type']?.text,
      m['@type-binding.pattern']?.range.startLine,
    ]);
  expect(shadowed).toEqual([
    ['xs', '?', 8],
    ['xs', '?', 14],
  ]);
});

describe('a local that shadows an array parameter takes its own type', () => {
  const bindingsFor = (source: string, name: string) =>
    emitSwiftScopeCaptures(source, 'shadow.swift')
      .filter((m) => m['@type-binding.name']?.text === name)
      .flatMap((m) => {
        const kind = ['@type-binding.annotation', '@type-binding.pattern'].find((k) => m[k]);
        return kind ? [[kind.replace('@type-binding.', ''), m['@type-binding.type']?.text]] : [];
      });

  // swiftc 6.4 binds `items` to the written type in each row. The query types the
  // annotation shapes it matches; every other shape is bound by the lexical
  // region, to its readable written type or else unknown (`?`), never `[Item]`.
  it.each([
    ['Guest', 'annotation', 'Guest'],
    ['Guest?', 'annotation', 'Guest'],
    ['[Guest]', 'annotation', '[Guest]'],
    ['[Guest]?', 'annotation', '[Guest]?'],
    ['Array<Guest>', 'annotation', 'Array'],
    ['Dictionary<String, Guest>', 'annotation', 'Dictionary'],
    ['Optional<Guest>', 'annotation', 'Optional'],
    ['(Guest, Int)', 'pattern', '?'],
    ['() -> Guest', 'pattern', '?'],
    ['some Marked', 'pattern', '?'],
    ['any Marked', 'pattern', '?'],
    ['[String: Guest]', 'pattern', '?'],
    ['([Guest])', 'pattern', '[Guest]'],
  ])('let items: %s binds one %s of %s', (annotation, kind, type) => {
    const source = `func f(_ items: [Item]) { let items: ${annotation} = make() }`;
    expect(bindingsFor(source, 'items')).toEqual([[kind, type]]);
  });

  it('binds a map closure inside the initializer that shadows its input', () => {
    const source =
      'func f(_ items: [Item]) { let items = items.map { items in items.marker() }; use(items) }';
    expect(bindingsFor(source, 'items')).toContainEqual(['pattern', 'Item']);
  });

  it('iterates the annotated array in an earlier tuple declaration', () => {
    const source =
      'func f(_ items: [Item], _ pair: ([Guest], Int)) { let (items, _) : ([Guest], Int) = pair; for items in items { use(items) } }';
    expect(bindingsFor(source, 'items')).toContainEqual(['pattern', 'Guest']);
  });

  it.each([
    ['func make() -> [Guest] { [] }', '', 'Guest'],
    ['func make() -> [Guest] { [] }', 'let make = { [Item]() };', '?'],
    ['func make() -> [Guest] { [] }', 'func make() -> [Item] { [] };', '?'],
    ['func make() -> [Guest] { [] }; func make(_ n: Int = 0) -> [Item] { [] }', '', '?'],
  ])('looks up the unshadowed local factory result (%#)', (factory, local, expected) => {
    const source = `${factory}
      func f(_ items: [Item]) { ${local} let guests = make(); for items in guests { use(items) } }`;
    expect(bindingsFor(source, 'items')).toContainEqual(['pattern', expected]);
  });

  it.each([
    ['func outer()', '', 'Guest'],
    ['func outer(makeGuests: () -> [Item])', '', '?'],
    ['func outer()', 'func makeGuests() -> [Item] { [] }', '?'],
  ])('checks the enclosing scope for a nested factory call in %s %s', (outer, local, expected) => {
    const source = `func makeGuests() -> [Guest] { [] }
      ${outer} {
        func nested(_ items: [Item]) {
          let guests = makeGuests()
          for items in guests { use(items) }
        }
        ${local}
      }`;
    expect(bindingsFor(source, 'items')).toContainEqual(['pattern', expected]);
  });

  it('keeps a locally redefined Optional unresolved', () => {
    const source =
      'typealias Optional<T> = Swift.Optional<Int>; func f(_ items: [Item], _ option: Optional<Guest>) { if let items = option { use(items) } }';
    expect(bindingsFor(source, 'items')).toContainEqual(['pattern', '?']);
  });

  it('unwraps Optional when a same-spelled local type or generic belongs to a different function', () => {
    const source = `func elsewhere() { typealias Optional = Int; let n: Optional = 1 }
func another<Optional>(_ value: Optional) {}
func f(_ items: [Item], _ option: Optional<Guest>) { if let items = option { use(items) } }`;
    expect(bindingsFor(source, 'items')).toContainEqual(['pattern', 'Guest']);
  });

  it.each([
    ['class Base { typealias Optional<T> = Swift.Optional<Int> }', 'class Child: Base {', '}', '?'],
    ['struct Other { typealias Optional = Int }', '', '', 'Guest'],
    [
      'struct Outer { struct Inner { typealias Optional<T> = Swift.Optional<Int> } }',
      'extension Outer.Inner {',
      '}',
      '?',
    ],
    [
      'struct Outer { struct Inner { typealias Optional = Int } }; struct Else { struct Inner {} }',
      'extension Else.Inner {',
      '}',
      'Guest',
    ],
    [
      'struct Owner {}; extension Owner { typealias Optional<T> = Swift.Optional<Int> }',
      'extension Owner {',
      '}',
      '?',
    ],
    ['struct Owner { typealias Swift = Int }', '', '', 'Guest'],
  ])(
    'looks up Optional in the nominal type or extension that owns the site (%#)',
    (declarations, open, close, expected) => {
      const name = declarations.includes('typealias Swift') ? 'Swift.Optional' : 'Optional';
      const source = `${declarations}
${open} func f(_ items: [Item], _ option: ${name}<Guest>) { if let items = option { use(items) } } ${close}`;
      expect(bindingsFor(source, 'items')).toContainEqual(['pattern', expected]);
    },
  );

  it.each(['Optional', 'Swift.Optional', 'Swift.Optional<Guest>'])(
    'reads the payload of %s.some from a standard optional',
    (name) => {
      const source = `func f(_ items: [Item], _ option: Guest?) { switch option { case ${name}.some(let items): use(items); default: break } }`;
      expect(bindingsFor(source, 'items')).toContainEqual(['pattern', 'Guest']);
    },
  );

  it('reads a qualified optional in a condition and preserves the payload of a user-declared Optional enum', () => {
    const condition =
      'func f(_ items: [Item], _ option: Guest?) { if case Optional.some(let items) = option { use(items) } }';
    expect(bindingsFor(condition, 'items')).toContainEqual(['pattern', 'Guest']);
    const shadow =
      'func f(_ items: [Item]) { enum Optional { case some(Item) }; let option: Optional = .some(Item()); switch option { case Optional.some(let items): use(items) } }';
    expect(bindingsFor(shadow, 'items')).toContainEqual(['pattern', 'Item']);
  });

  it('types a tuple declaration from its annotation', () => {
    const source = 'func f(_ items: [Item]) { let (items, n): ([Guest], Int) = make() }';
    expect(bindingsFor(source, 'items')).toEqual([['pattern', '[Guest]']]);
  });

  // `items` is the loop, `if let`, `case` or closure variable; its type comes from
  // the expression it is matched against. Another name is typed by its written
  // type, and an expression that is not a name with a written type is unknown.
  it.each([
    ['for items in guests { use(items) }', 'Guest'],
    ['for items in items { use(items) }', 'Item'],
    ['for items in other.items { use(items) }', '?'],
    ['for items in makeGuests() { use(items) }', '?'],
    ['for (items, n) in pairs { use(items) }', 'Guest'],
    ['for (n, items) in pairs { use(items) }', 'Int'],
    ['for case let items? in optionals { use(items) }', 'Guest'],
    ['while let items = store.next() { use(items) }', '?'],
    ['if let items = guests.first { use(items) }', 'Guest'],
    ['if let items = items.first { use(items) }', 'Item'],
    ['guard let items = guests.last else { return }; use(items)', 'Guest'],
    ['if case .some(let items) = maybe { use(items) }', 'Guest'],
    ['switch maybe { case .some(let items): use(items); default: break }', 'Guest'],
    ['switch any { case let items as Guest: use(items); default: break }', 'Guest'],
    ['guests.reduce(0) { n, items in use(items) }', '?'],
    ['let (items, _) = pair; use(items)', 'Guest'],
    // `groups` was rebound by the first clause, so the parameter's type is not read.
    ['if let groups = pools.first, let items = groups.first { use(items) }', '?'],
  ])('%s binds items to %s', (statement, type) => {
    const source = `func f(_ items: [Item], _ guests: [Guest], _ pairs: [(Guest, Int)], _ pair: (Guest, Int), _ maybe: Guest?, _ optionals: [Guest?], _ any: Any, _ groups: [Guest], _ pools: [[Item]]) { ${statement} }`;
    const bound = bindingsFor(source, 'items').filter(([kind]) => kind === 'pattern');
    expect(bound).toEqual([['pattern', type]]);
  });

  it.each([
    ['[Guest]?', 'if let items = xs?.first { use(items) }', 'Guest'],
    ['Optional<[Guest]>', 'if let items = xs?.last { use(items) }', 'Guest'],
    ['[Guest?]?', 'if let items = xs?.first { use(items) }', 'Guest?'],
    ['[Guest]?', 'guard let items = xs!.last else { return }; use(items)', 'Guest'],
    ['[Guest]?', 'if let items = xs.first { use(items) }', '?'],
    ['[Guest]?', 'for items in xs { use(items) }', '?'],
    ['[Guest]??', 'if let items = xs?.first { use(items) }', '?'],
  ])('respects collection unwrapping for %s in %s', (type, statement, expected) => {
    const source = `func f(_ items: [Item], _ xs: ${type}) { ${statement} }`;
    expect(bindingsFor(source, 'items').filter(([kind]) => kind === 'pattern')).toEqual([
      ['pattern', expected],
    ]);
  });

  // An extension in another file can change the callback input. Preserve the
  // collection spelling until the resolver can check the visible overloads.
  it.each([
    ['guests.forEach', '[Guest].forEach'],
    ['items.forEach', '[Item].forEach'],
    ['xs?.forEach', '[Guest].forEach'],
  ])('defers the callback type of %s to workspace resolution', (callee, spelling) => {
    const source = `func f(_ items: [Item], _ guests: [Guest], _ xs: [Guest]?) {
      ${callee} { items in use(items) }
    }`;
    const patterns = emitSwiftScopeCaptures(source, 'shadow.swift').filter(
      (m) => m['@type-binding.name']?.text === 'items' && m['@type-binding.pattern'],
    );
    expect(patterns).toMatchObject([
      {
        '@type-binding.type': { text: '?' },
        '@type-binding.declared-spelling': { text: spelling },
      },
    ]);
  });

  // The payload comes from the enum the subject's written type names, not from another
  // enum that has a case of the same name (swiftc 6.4 runs `Guest.marker` in each row
  // that binds Guest).
  const nested =
    'struct Wrapper { enum Inner { case wrapped(Address) }; enum Kind { case w(Guest) } }';
  it.each([
    [`${nested}\nenum Inner { case wrapped(Guest) }`, 'Inner', '.wrapped(let items)', 'Guest'],
    [
      `${nested}\nenum Inner { case wrapped(Guest) }`,
      'Wrapper.Inner',
      '.wrapped(let items)',
      'Address',
    ],
    [nested, 'Wrapper.Kind', '.w(let items)', 'Guest'],
    [
      `${nested}\nextension Wrapper { enum Extra { case w(Guest) } }`,
      'Wrapper.Extra',
      '.w(let items)',
      'Guest',
    ],
    ['enum Pair { case pair(first: Guest, second: Item) }', 'Pair', '.pair(let items, _)', 'Guest'],
    ['enum Pair { case pair(first: Guest, second: Item) }', 'Pair', '.pair(_, let items)', 'Item'],
    ['enum Tree { indirect case node(Guest) }', 'Tree', '.node(let items)', 'Guest'],
    ['enum Choice { case some(Guest) }', 'Choice', '.some(let items)', 'Guest'],
    ['enum Choice { case some(Guest) }', 'Choice', 'Choice.some(let items)', 'Guest'],
    ['enum Several { case none1, some1(Guest) }', 'Several', '.some1(let items)', 'Guest'],
    ['enum Several { case none1, some1(Guest) }', 'Several', '.none1(let items)', '?'],
    ['enum Several { case a(Guest), b(Item) }', 'Several', '.a(let items)', 'Guest'],
    ['enum Several { case a(Guest), b(Item) }', 'Several', '.b(let items)', 'Item'],
    [nested, 'Wrapper.Missing', '.w(let items)', '?'],
    [`${nested}\nenum Inner { case wrapped(Guest) }`, 'Wrapper.Kind', '.wrapped(let items)', '?'],
    // The subject type is declared in a different file. Neither a function-local type
    // nor a nested type in an unrelated outer declaration can supply its payload.
    ['func other() { enum Choice { case value(Item) } }', 'Choice', '.value(let items)', '?'],
    [
      'struct Other { struct Box { enum Choice { case value(Item) } } }',
      'Box.Choice',
      '.value(let items)',
      '?',
    ],
  ])('%s: %s %s binds items to %s', (declarations, subject, pattern, type) => {
    const source = `${declarations}\nfunc f(_ items: [Item], _ e: ${subject}) { switch e { case ${pattern}: use(items); default: break } }`;
    expect(bindingsFor(source, 'items').filter(([kind]) => kind === 'pattern')).toEqual([
      ['pattern', type],
    ]);
  });
});

describe('optional named array access within its binding region', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['try? await load()', ['load']],
    ['try await load()', ['load']],
    ['try? await store.load()', []],
  ] as const)('recovers only bare callees through %s', (expression, expected) => {
    // A second condition disambiguates the body from a trailing closure in
    // tree-sitter-swift. The guard form exercises the initializer on its own.
    for (const statement of [
      `if let items = ${expression}, !items.isEmpty { use(items) }`,
      `guard let items = ${expression} else { return }; use(items)`,
    ]) {
      const source = `func check(_ items: [Int]) async throws { ${statement} }`;
      const captures = emitSwiftScopeCaptures(source, 'conditions.swift');
      const calls = captures.filter(
        (m) => m['@type-binding.constructor'] && m['@type-binding.name']?.text === 'items',
      );
      expect(
        calls.map((m) => m['@type-binding.type'].text),
        statement,
      ).toEqual(expected);
    }
  });

  it('anchors a while-let call in the loop body', () => {
    const source = `func f(_ items: [Item]) {
    while let items = next() { use(items) }
    use(items)
}`;
    const captures = emitSwiftScopeCaptures(source, 'loop.swift');
    const calls = captures.filter(
      (m) => m['@type-binding.constructor'] && m['@type-binding.name']?.text === 'items',
    );
    expect(calls.map((m) => m['@type-binding.type'].text)).toEqual(['next']);
    const range = calls[0]['@type-binding.constructor'].range;
    expect(
      captures.some(
        (m) =>
          m['@scope.block']?.range.startLine === range.startLine &&
          m['@scope.block'].range.startCol === range.startCol &&
          m['@scope.block'].range.endLine === range.startLine,
      ),
    ).toBe(true);
  });

  it('anchors call bindings only in successful if and guard regions', () => {
    const source = `func check(_ items: [Int]) {
    if let items = load(), !items.isEmpty {
        use(items)
    } else { use(items) }
    guard let items = load(), !items.isEmpty else { use(items); return }
    use(items)
}`;
    const captures = emitSwiftScopeCaptures(source, 'conditions.swift');
    const blocks = captures.flatMap((match) => match['@scope.block']?.range ?? []);
    const constructors = captures.flatMap((match) =>
      match['@type-binding.name']?.text === 'items' && match['@type-binding.type']?.text === 'load'
        ? [match['@type-binding.constructor'].range]
        : [],
    );
    expect(constructors.map((range) => [range.startLine, range.startCol])).toEqual([
      [2, source.split('\n')[1].indexOf(',')],
      [5, source.split('\n')[4].indexOf(',')],
      [5, source.split('\n')[4].length],
    ]);
    for (const point of constructors) {
      expect(
        blocks.filter(
          (range) => range.startLine === point.startLine && range.startCol === point.startCol,
        ),
      ).toHaveLength(1);
      expect([point.endLine, point.endCol]).toEqual([point.startLine, point.startCol]);
    }
  });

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
      [3, '3|xs|i'],
      [4, '3|xs|i'],
      [6, '3|xs|i'],
      [10, '3|xs|i'],
      [13, '3|xs|i'],
      [14, '3|xs|i'],
    ]);
  });

  it('records an unresolved step for a missing container or element unwrap', () => {
    const source = `struct Item { func marker() {} }
func missingContainer(_ xs: Array<Item>?) { xs[0].marker() }
func missingElement(_ xs: Array<Item?>) { xs[0].marker() }
`;
    expect(markerChains(source)).toEqual([
      [2, '3|xs|i|~'],
      [3, '3|xs|i|~'],
    ]);
  });

  it('keeps repeated unwrap calls with a dynamic subscript as unresolved captures', () => {
    const source = `func literal(_ repos: [Repo??]) { repos[0]!!.marker() }
func dynamic(_ repos: [Repo??], _ i: Int) { repos[i]!!.marker() }
func offset(_ repos: [Repo??], _ i: Int) { repos[i + 1]!!.marker() }`;
    expect(markerChains(source)).toEqual([
      [1, '3|repos|i'],
      [2, '3|repos|i|~'],
      [3, '3|repos|i|~'],
    ]);
  });

  it('rejects unwrapped sugar optional elements and keeps chained/force-unwrapped forms (#4527)', () => {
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
      [5, '3|xs|i|~'],
      [6, '3|xs|i'],
      [7, '3|ys|i'],
      [8, '3|xs|i'],
      [9, '3|xs|i|~'],
      [10, '3|ys|i|~'],
      [11, '3|xs|i|fprop|~'],
      [14, '3|ls|i|~'],
      [15, '3|ls|i'],
      [18, '3|xs|i'],
      [19, '3|xs|i'],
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
      [7, 'marker', '3|xs|i'],
      [8, 'marker', '3|xs|i'],
      [9, 'ready', '3|ys|i'],
      [9, 'marker', '3|ys|i'],
      [10, 'marker', '3|xs|i'],
      [12, 'marker', '3|xs|i'],
      [15, 'marker', '3|xs|i'],
      [16, 'marker', '3|decoy|i|~'],
      [18, 'marker', '3|ys|i'],
      [22, 'marker', '3|xs|i|~'],
    ]);
  });

  it('caches per-scope bindings instead of rescanning statements quadratically across N calls', () => {
    const measure = (count: number) => {
      const bodyCalls = Array.from({ length: count }, () => '    xs[0].marker()').join('\n');
      const source = `struct Item { func marker() {} }\nfunc lots(_ xs: [Item]) {\n${bodyCalls}\n}\n`;
      const spy = vi.spyOn(swiftMethodConfig, 'extractParameters');
      const chains = markerChains(source);
      const calls = spy.mock.calls.length;
      spy.mockRestore();
      expect(chains).toHaveLength(count);
      expect(chains.every(([, chain]) => chain === '3|xs|i')).toBe(true);
      return calls;
    };
    expect(measure(320)).toBe(measure(80));
  });
});

describe('a lexical binding that reuses a collection parameter name', () => {
  // The pattern binding the lexical region gives `items`: its type, and the
  // spelling the written type keeps (undefined when there is none).
  const patternOf = (parameter: string, body: string) => {
    const matches = emitSwiftScopeCaptures(
      `func f(_ items: ${parameter}, _ other: [Guest]?, _ any: Any) { ${body} }`,
      'lexical.swift',
    ).filter(
      (m) => m['@type-binding.pattern'] !== undefined && m['@type-binding.name']?.text === 'items',
    );
    return matches.map((m) => [
      m['@type-binding.type']?.text,
      m['@type-binding.declared-spelling']?.text,
    ]);
  };

  // swiftc 6.4: inside each block `items` is the payload, never the Optional.
  const unwrapForms = [
    'if let items = items { use(items) }',
    'if let items { use(items) }',
    'guard let items = items else { return }; use(items)',
    'guard let items else { return }; use(items)',
    'if var items = items { use(items) }',
    'guard var items = items else { return }; use(items)',
    'while let items = items { use(items) }',
    'if case let items? = items { use(items) }',
  ];

  it.each([
    ['[Item]?', '[Item]', undefined],
    ['[Item]!', '[Item]', undefined],
    ['Array<Item>?', 'Array', 'Array<Item>'],
    ['Optional<Array<Item>>', 'Array', 'Array<Item>'],
    ['Swift.Optional<Swift.Array<Item>>', 'Swift', 'Swift.Array<Item>'],
  ])('unwraps %s to its collection in every optional-binding form', (parameter, type, spelling) => {
    for (const body of unwrapForms) {
      expect(patternOf(parameter, body), `${parameter}: ${body}`).toEqual([[type, spelling]]);
    }
  });

  it.each([
    ['if let items = items as? [Item] { use(items) }', '[Item]'],
    ['if let items = any as? [Guest] { use(items) }', '[Guest]'],
    ['if let items = any as? [Guest]? { use(items) }', '[Guest]?'],
    ['if let items = other { use(items) }', '[Guest]'],
    ['if case .some(let items) = other { use(items) }', '[Guest]'],
    ['switch other { case .some(let items): use(items); default: break }', '[Guest]'],
    ['switch other { case let items: use(items) }', '[Guest]?'],
    ['switch any { case let items: use(items) }', 'Any'],
    ['switch unknown() { case let items: use(items) }', '?'],
    ['if case .some(let items) = unknown() { use(items) }', '?'],
    ['if let items: [Guest] = other { use(items) }', '[Guest]'],
    ['guard var items: [Guest] = other else { return }; use(items)', '[Guest]'],
    ['while let items: [Guest] = other { use(items) }', '[Guest]'],
  ])('%s binds items to %s', (body, type) => {
    expect(patternOf('[Item]?', body).map(([bound]) => bound)).toEqual([type]);
  });

  // A bare loop variable is typed by what it iterates: only `for items in items` is
  // the parameter's own element.
  it.each([
    ['for items in items { use(items) }', 'Item'],
    ['for items in other { use(items) }', '?'],
    ['for items in makeGroups() { use(items) }', '?'],
  ])('%s binds items to %s', (body, type) => {
    expect(patternOf('[Item]', body).map(([bound]) => bound)).toEqual([type]);
  });

  // The written type of every parameter shape is read from the parameter's own
  // type child, so a binding that copies it keeps the whole type, `!` included.
  it.each([
    ['_ items: [Item]?', '[Item]'],
    ['with items: [Item]?', '[Item]'],
    ['_ items: [Item]? = nil', '[Item]'],
    ['_ items: inout [Item]?', '[Item]'],
    ['_ items: [Item]!', '[Item]'],
    ['_ items: Optional<Array<Item>>', 'Array'],
  ])('func f(%s) types `if case let items? = items` as %s', (parameter, type) => {
    const matches = emitSwiftScopeCaptures(
      `func f(${parameter}) { if case let items? = items { use(items) } }`,
      'parameter-shapes.swift',
    ).filter((m) => m['@type-binding.pattern'] !== undefined);
    expect(matches.map((m) => m['@type-binding.type']?.text)).toEqual([type]);
  });
});
