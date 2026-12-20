import path from 'node:path';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import {
  describe,
  expect,
  FIXTURES,
  getRelationships,
  it,
  useFixture,
  useProject,
} from '../../../support/fixtures.js';

describe('Swift private access with an unmodelled macro', () => {
  const files = {
    'Macro.swift': '#CreateHelpers()\n',
    'Picker.swift': `struct Picker {
    private func hidden(_ value: Int) -> Int { value }
    func inside(_ p: Picker) -> Int { p.hidden(1) }
}
extension Picker {
    func extended(_ p: Picker) -> Int { p.hidden(2) }
}
private extension Picker {
    func inherited(_ value: Int) -> Int { value }
}
func rejected(_ p: Picker) -> Int { p.hidden(3) }
func fileVisible(_ p: Picker) -> Int { p.inherited(4) }
`,
  };

  it('keeps private access on cache replay even without overload ranking', async () => {
    await assertCachedCalls(files, [
      'Function:Picker.swift:Picker.inside#1 -> Function:Picker.swift:Picker.hidden#1',
      'Function:Picker.swift:Picker.extended#1 -> Function:Picker.swift:Picker.hidden#1',
      'Function:Picker.swift:fileVisible#1~Picker -> Function:Picker.swift:Picker.inherited#1',
    ]);
  }, 120_000);
});

it('keeps private implicit calls within their owner on cache replay', async () => {
  await assertCachedCalls(
    {
      'Family.swift': `class Parent {
    private func act(kind: Int) -> Int { kind }
    func own() -> Int { act(kind: 1) }
}
class Child: Parent {
    func fromChild() -> Int { act(kind: 2) }
}
extension Child {
    func fromExtension() -> Int { act(kind: 3) }
}
extension Parent {
    func sameFile() -> Int { act(kind: 4) }
}
`,
    },
    [
      'Function:Family.swift:Parent.own#0 -> Function:Family.swift:Parent.act#1',
      'Function:Family.swift:Parent.sameFile#0 -> Function:Family.swift:Parent.act#1',
    ],
  );
}, 120_000);

describe('Swift top-level function overloads (#4563)', () => {
  const result = useFixture('swift-overloads-4563', {
    's.swift': `func swiftHelperOne() -> Int { return 10 }
func swiftHelperTwo() -> Int { return 20 }

func f(_ x: Int) -> Int { return swiftHelperOne() }
func f(_ x: String) -> Int { return 2 }
func f(_ x: Int, _ y: Int) -> Int { return swiftHelperTwo() }

func labelled(_ x: Int) -> Int { swiftHelperOne() }
func labelled(x: Int) -> Int { swiftHelperTwo() }
func labelled(with x: Int) -> Int { swiftHelperOne() + swiftHelperTwo() }
func plain() -> Int { labelled(1) }
func direct() -> Int { labelled(x: 1) }
func external() -> Int { labelled(with: 1) }

func load(from path: String) -> Int { swiftHelperOne() }
func convert(from x: Int) -> Int { swiftHelperOne() }
func convert(to x: String) -> Int { swiftHelperTwo() }
func useLoad() -> Int { load(from: "path") }

func useSwift() -> Int {
    return f(1, 2)
}
`,
  });

  function callsFrom(callerId: string): string[] {
    return [...result().graph.iterRelationships()]
      .filter((rel) => rel.type === 'CALLS' && rel.sourceId === callerId)
      .map((rel) => rel.targetId)
      .sort();
  }

  it('keeps ordinary IDs when the name and parameter types already distinguish the function', () => {
    expect(callsFrom('Function:s.swift:useLoad#0')).toEqual(['Function:s.swift:load#1~String']);
    expect(callsFrom('Function:s.swift:load#1~String')).toEqual([
      'Function:s.swift:swiftHelperOne#0',
    ]);
    expect(callsFrom('Function:s.swift:convert#1~Int')).toEqual([
      'Function:s.swift:swiftHelperOne#0',
    ]);
    expect(callsFrom('Function:s.swift:convert#1~String')).toEqual([
      'Function:s.swift:swiftHelperTwo#0',
    ]);
  });

  it('preserves external labels on both sides of calls between equal-type overloads', () => {
    const [plain, direct, external] = ['plain', 'direct', 'external'].map((caller) => {
      const targets = callsFrom(`Function:s.swift:${caller}#0`);
      expect(targets).toHaveLength(1);
      return targets[0];
    });
    expect(new Set([plain, direct, external]).size).toBe(3);
    expect(callsFrom(plain)).toEqual(['Function:s.swift:swiftHelperOne#0']);
    expect(callsFrom(direct)).toEqual(['Function:s.swift:swiftHelperTwo#0']);
    expect(callsFrom(external)).toEqual([
      'Function:s.swift:swiftHelperOne#0',
      'Function:s.swift:swiftHelperTwo#0',
    ]);
  });

  it('keeps separate declarations and attributes calls to the enclosing overload', () => {
    const { graph } = result();
    expect(graph.getNode('Function:s.swift:f#1~Int')).toBeDefined();
    expect(graph.getNode('Function:s.swift:f#1~String')).toBeDefined();
    expect(graph.getNode('Function:s.swift:f#2~Int,Int')).toBeDefined();
    expect(callsFrom('Function:s.swift:useSwift#0')).toEqual(['Function:s.swift:f#2~Int,Int']);
    expect(callsFrom('Function:s.swift:f#1~Int')).toEqual(['Function:s.swift:swiftHelperOne#0']);
    expect(callsFrom('Function:s.swift:f#2~Int,Int')).toEqual([
      'Function:s.swift:swiftHelperTwo#0',
    ]);
  });
});

describe('Swift uppercase call targets', () => {
  const result = useFixture('swift-uppercase-callees', {
    'Main.swift': `func useLocal() { 𐐀act() }
func useSibling() { 𐐀other() }
func useType() { _ = 𐐀Model() }
func useFrom() { 𐐀choose(from: 1) }
func useTo() { 𐐀choose(to: 1) }
#if true
func 𐐀act() {}
#endif
class 𐐀Model {}
`,
    'Sibling.swift': `func 𐐀other() {}
func 𐐀choose(from value: Int) { first() }
func 𐐀choose(to value: Int) { second() }
func first() {}
func second() {}
`,
  });

  it('resolves uppercase free functions and keeps nominal initializers', () => {
    const calls = getRelationships(result(), 'CALLS').filter((edge) =>
      ['useLocal', 'useSibling', 'useType'].includes(edge.source),
    );
    calls.sort((a, b) => a.source.localeCompare(b.source));
    expect(calls.map((edge) => [edge.source, edge.rel.targetId])).toEqual([
      ['useLocal', 'Function:Main.swift:𐐀act#0'],
      ['useSibling', 'Function:Sibling.swift:𐐀other#0'],
      ['useType', 'Class:Main.swift:𐐀Model'],
    ]);
  });

  it('preserves argument labels for uppercase overloads in another file', () => {
    const calls = getRelationships(result(), 'CALLS');
    const chosen = (source: string) => {
      const targets = calls.filter((edge) => edge.source === source);
      expect(targets).toHaveLength(1);
      return calls
        .filter((edge) => edge.rel.sourceId === targets[0].rel.targetId)
        .map((edge) => edge.target);
    };
    expect(chosen('useFrom')).toEqual(['first']);
    expect(chosen('useTo')).toEqual(['second']);
  });
});

describe('Swift overloads with the same erased parameter type', () => {
  const result = useProject(path.join(FIXTURES, '../compiler-conformance/swift-overloads'));

  it('separates specialized declarations and preserves the ID of an uncontested one', () => {
    const { graph } = result();
    const calls = [...graph.iterRelationships()].filter((edge) => edge.type === 'CALLS');
    expect(graph.getNode('Function:Input.swift:lone#1~Box')).toBeDefined();
    for (const [type, helper, caller] of [
      ['Int', 'number', 'first'],
      ['String', 'text', 'second'],
    ]) {
      const id = `Function:Input.swift:read#1~Box~types:Box<${type}>`;
      expect(graph.getNode(id)).toBeDefined();
      expect(calls.filter((edge) => edge.sourceId === id).map((edge) => edge.targetId)).toEqual([
        `Function:Input.swift:${helper}#0`,
      ]);
      expect(
        calls
          .filter((edge) => edge.sourceId === `Function:Calls.swift:${caller}#1~Box`)
          .map((edge) => edge.targetId),
      ).toEqual([id]);
    }
  });
});

describe('Swift implicit calls with a result-only pair after another overload', () => {
  const result = useFixture('swift-result-pair', {
    'Factory.swift': `struct Factory {
  func make(_ x: String) -> Bool { true }
  func stringValue() -> String { make(3) }
  func numberValue() -> Int { make(3) }
  func other() -> Bool { make("abc") }
  func unconstrained() { _ = make(3) }
  func erased() -> Any { make(3) }
  func unknown(_ input: Any) -> Bool { make(input) }
  func wrongLiteral() -> Bool { make(3) }
  func unsupported() -> String { make(true) }
}`,
    'Int.swift': 'extension Factory { func make(_ x: Int) -> Int { 1 } }',
    'Text.swift': 'extension Factory { func make(_ x: Int) -> String { "result" } }',
  });

  it('uses the argument and result even when the first registered method has different inputs', () => {
    const calls = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'make');
    for (const [source, file] of [
      ['stringValue', 'Text.swift'],
      ['numberValue', 'Int.swift'],
      ['other', 'Factory.swift'],
    ]) {
      const targets = calls
        .filter((edge) => edge.source === source)
        .map((edge) => edge.rel.targetId);
      expect(targets, source).toEqual([`Function:${file}:Factory.make#1`]);
    }
  });

  it('declines a discarded result and an existential that admits either return type', () => {
    const calls = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'make');
    expect(calls.filter(({ source }) => ['unconstrained', 'erased'].includes(source))).toEqual([]);
  });

  it('never uses the result to bypass an unknown or incompatible argument', () => {
    const calls = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'make');
    expect(
      calls.filter(({ source }) => ['unknown', 'wrongLiteral', 'unsupported'].includes(source)),
    ).toEqual([]);
  });
});

describe('Swift result ties with unresolved literal conversions', () => {
  const result = useFixture('swift-uncertain-literals', {
    'Mixer.swift': `struct Token {}
struct Mixer {
  func convert(_ x: Double) -> Bool { true }
  func opaque(_ x: Token) -> Bool { true }
  func numeric() -> Bool { convert(3) }
  func unknown() -> Bool { opaque(true) }
}`,
    'Int.swift': `extension Mixer {
  func convert(_ x: Int) -> Int { 1 }
  func opaque(_ x: Int) -> Int { 1 }
}`,
    'Text.swift': `extension Mixer {
  func convert(_ x: Int) -> String { "int" }
  func opaque(_ x: Int) -> String { "int" }
}`,
  });

  it('does not rank two numeric conversions or assume a custom literal conformance', () => {
    const calls = getRelationships(result(), 'CALLS');
    expect(calls.filter(({ target }) => ['convert', 'opaque'].includes(target))).toEqual([]);
  });
});

// Swift accepts each declaration and rejects an unconstrained choose(by:) as ambiguous.
describe('Swift free functions overloaded only by result type', () => {
  const result = useFixture('swift-result-overloads', {
    'main.swift': `func number() -> Int { 1 }
func text() -> String { "text" }
func choose(by x: Int) -> Int { number() }
func choose(by x: Int) -> String { text() }
func mixed(by x: Int) -> Int { number() }
func mixed(by x: Int) -> String { text() }
func mixed(with x: Int) -> Int { number() }
func make() -> Int { number() }
func make() -> String { text() }
func select(_ x: Int) -> Int { number() }
func select(_ x: Int) -> String { text() }
func ambiguous() { _ = choose(by: 0) }
func explicitResult() -> Int { return choose(by: 0) }
func shorthand() -> String { select(3) }
func typedValue() -> String { let value: String = mixed(by: 1); return value }
func emptyArguments() -> String { make() }
func nested() -> String { let fn = { choose(by: 1) }; return "?" }
func argument() -> String { identity(choose(by: 1)) }
func identity<T>(_ value: T) -> T { value }
func consume() -> String { _ = make(); return "?" }
typealias Alias = String
func unprovenAlias() -> Alias { choose(by: 0) }
struct Box<T> { let value: T }
func unpack(_ x: Box<Int>) -> Int { x.value }
func unpack(_ x: Box<String>) -> String { x.value }
func valid(_ x: Box<String>) -> String { unpack(x) }
func conflicting(_ x: Box<String>) -> Int { return unpack(x) }
func localReturns(_ flag: Bool) -> Int {
    func inner() -> String { return choose(by: 2) }
    let f: () -> String = { if flag { return choose(by: 3) }; return "no" }
    return 0
}
`,
  });

  it('attributes each body to its own declaration with or without argument labels', () => {
    const { graph } = result();
    const calls = [...graph.iterRelationships()].filter((edge) => edge.type === 'CALLS');
    for (const signature of ['choose#1~Int', 'mixed#1~Int~labels:by', 'make#0', 'select#1~Int']) {
      for (const [type, helper] of [
        ['Int', 'number'],
        ['String', 'text'],
      ]) {
        const id = `Function:main.swift:${signature}~returns:${type}`;
        expect(graph.getNode(id)).toBeDefined();
        expect(calls.filter((edge) => edge.sourceId === id).map((edge) => edge.targetId)).toEqual([
          `Function:main.swift:${helper}#0`,
        ]);
      }
    }
    expect(graph.getNode('Function:main.swift:mixed#1~Int~labels:with')).toBeDefined();
    expect(calls.filter((edge) => edge.sourceId === 'Function:main.swift:ambiguous#0')).toEqual([]);
  });

  it('never lets the result context override a specialized argument', () => {
    const calls = getRelationships(result(), 'CALLS').filter((call) => call.target === 'unpack');
    const targets = (source: string) =>
      calls.filter((call) => call.source === source).map((call) => call.rel.targetId);
    expect(targets('valid')).toEqual(['Function:main.swift:unpack#1~Box~returns:String']);
    // Swift rejects the conflicting return. It cannot justify a Box<Int> argument.
    expect(targets('conflicting')).not.toContain('Function:main.swift:unpack#1~Box~returns:Int');
  });

  it('uses the expected type of a direct return or typed local initializer, excluding nested calls', () => {
    const calls = getRelationships(result(), 'CALLS').filter((call) =>
      ['choose', 'mixed', 'make', 'select'].includes(call.target),
    );
    const targets = (source: string) =>
      calls.filter((call) => call.source === source).map((call) => call.rel.targetId);
    for (const [source, signature] of [
      ['explicitResult', 'choose#1~Int~returns:Int'],
      ['shorthand', 'select#1~Int~returns:String'],
      ['typedValue', 'mixed#1~Int~labels:by~returns:String'],
      ['emptyArguments', 'make#0~returns:String'],
    ])
      expect(targets(source), source).toEqual([`Function:main.swift:${signature}`]);
    for (const source of ['ambiguous', 'nested', 'argument', 'consume', 'unprovenAlias'])
      expect(targets(source), source).toEqual([]);
    expect(targets('localReturns')).toEqual([]);
    expect(targets('inner')).not.toContain('Function:main.swift:choose#1~Int~returns:Int');
  });
});
