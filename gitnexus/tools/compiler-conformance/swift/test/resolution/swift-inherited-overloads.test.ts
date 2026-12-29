/**
 * #3426 — an unqualified call sees the enclosing type's methods and the ones
 * it inherits as one overload set. swiftc resolves `choose("x")` below to
 * `Picker.choose(_: String)` and `choose(3)` to `Chooser.choose(_: Any)`.
 * Unqualified Swift calls carry no argument types, so both calls stay
 * ambiguous instead of resolving to the nearer `Any` overload.
 */
import {
  describe,
  it,
  expect,
  getRelationships,
  getResolutionOutcomes,
  useFixture,
} from '../../../support/fixtures.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

const TYPES = `class Picker {
    func choose(_ value: String) -> Int { 1 }
    func pick(_ value: Int) -> Int { value }
    func reset() -> Int { 0 }
}
class Chooser: Picker {
    func choose(_ value: Any) -> Int { 2 }
    override func pick(_ value: Int) -> Int { value + 1 }
    func reset(_ to: Int = 1) -> Int { to }
    func fromBody() -> Int { choose("x") }
}
`;

const CALLERS = `extension Chooser {
    func fromExtension() -> Int { choose("x") }
    func general() -> Int { choose(3) }
    func overridden() -> Int { pick(1) }
    func parameterless() -> Int { reset() }
}
`;

describe.skipIf(!swiftAvailable)(
  'Swift inherited overloads compete with nearer ones (#3426)',
  () => {
    const result = useFixture(
      'swift-inherited-overloads',
      {
        'Types.swift': TYPES,
        'Callers.swift': CALLERS,
        'Use.swift': `func onReceiver(_ chooser: Chooser) -> Int { chooser.choose("x") }
func onOverride(_ chooser: Chooser) -> Int { chooser.pick(1) }
`,
      },
      { skipGraphPhases: true },
    );

    function callTargetsFrom(callerName: string): string[] {
      return getRelationships(result(), 'CALLS')
        .filter((edge) => edge.source === callerName)
        .map((edge) => `${edge.targetFilePath}:${edge.target}`);
    }

    it('does not resolve choose(...) to the nearer Any overload in an extension or a type body', () => {
      expect(callTargetsFrom('fromExtension')).toEqual([]);
      expect(callTargetsFrom('general')).toEqual([]);
      expect(callTargetsFrom('fromBody')).toEqual([]);
    });

    it('records the choose(...) calls as suppressed rather than dropping them silently', () => {
      const suppressed = getResolutionOutcomes(result()).filter(
        (outcome) => outcome.kind === 'suppressed' && outcome.name === 'choose',
      );
      expect(suppressed.length).toBeGreaterThanOrEqual(3);
    });

    // swiftc resolves reset() to Picker.reset(); a parameterless inherited
    // method is not hidden by a nearer overload whose only parameter is
    // defaulted. Without overload ranking for defaults, the call keeps both.
    it('does not let a defaulted nearer overload hide a parameterless inherited one', () => {
      expect(callTargetsFrom('parameterless')).toEqual([]);
      const resetOutcomes = getResolutionOutcomes(result()).filter(
        (outcome) => outcome.name === 'reset' && outcome.filePath === 'Callers.swift',
      );
      expect(resetOutcomes).toHaveLength(1);
      const [outcome] = resetOutcomes;
      expect(outcome?.kind).toBe('suppressed');
      const candidateIds = outcome?.kind === 'suppressed' ? outcome.candidateIds : [];
      // Picker.reset() is declared on line 4 of Types.swift, Chooser.reset(_:) on line 9.
      expect(candidateIds.some((id) => id.startsWith('def:Types.swift#4:'))).toBe(true);
      expect(candidateIds.some((id) => id.startsWith('def:Types.swift#9:'))).toBe(true);
    });

    it('keeps the inherited String overload in contention on an explicit receiver', () => {
      expect(callTargetsFrom('onReceiver')).toEqual([]);
      const outcome = getResolutionOutcomes(result()).find(
        (o) => o.name === 'choose' && o.filePath === 'Use.swift',
      );
      const candidates = outcome?.kind === 'suppressed' ? outcome.candidateIds : [];
      expect(candidates.some((id) => id.startsWith('def:Types.swift#2:'))).toBe(true);
      expect(candidates.some((id) => id.startsWith('def:Types.swift#7:'))).toBe(true);
    });

    it.each(['overridden', 'onOverride'])('keeps the override as the target in %s', (caller) => {
      expect(callTargetsFrom(caller)).toEqual(['Types.swift:pick']);
      const target = getRelationships(result(), 'CALLS').find((edge) => edge.source === caller)?.rel
        .targetId;
      expect(target).toContain('Chooser.pick');
    });
  },
);
