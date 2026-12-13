import { describe, expect, it, useFixture } from '../../../support/fixtures.js';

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
