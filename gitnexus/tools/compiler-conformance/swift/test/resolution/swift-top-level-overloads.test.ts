import path from 'node:path';
import {
  describe,
  expect,
  FIXTURES,
  it,
  useFixture,
  useProject,
} from '../../../support/fixtures.js';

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
});
