import { describe, expect, it } from 'vitest';
import { emitSwiftScopeCaptures } from '../../src/core/ingestion/languages/swift/captures.js';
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
    [29, 29],
    [30, 30],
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
    ['if let items = other { use(items) }', '[Guest]'],
    ['if case .some(let items) = other { use(items) }', '[Guest]'],
    ['switch other { case .some(let items): use(items); default: break }', '[Guest]'],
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
