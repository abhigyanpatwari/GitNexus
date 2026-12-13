import { describe, expect, it, useFixture } from '../../../support/fixtures.js';

describe('Swift top-level function overloads (#4563)', () => {
  const result = useFixture('swift-overloads-4563', {
    's.swift': `func swiftHelperOne() -> Int { return 10 }
func swiftHelperTwo() -> Int { return 20 }

func f(_ x: Int) -> Int { return swiftHelperOne() }
func f(_ x: String) -> Int { return 2 }
func f(_ x: Int, _ y: Int) -> Int { return swiftHelperTwo() }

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
