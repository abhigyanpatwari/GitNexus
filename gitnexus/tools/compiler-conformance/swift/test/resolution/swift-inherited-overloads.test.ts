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
      { 'Types.swift': TYPES, 'Callers.swift': CALLERS },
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
    // method is not hidden by a nearer overload whose only parameter is defaulted.
    it('does not let a defaulted nearer overload hide a parameterless inherited one', () => {
      const targets = getRelationships(result(), 'CALLS')
        .filter((edge) => edge.source === 'parameterless')
        .map((edge) => edge.rel.targetId);
      expect(targets.some((id) => id.includes('Chooser.reset'))).toBe(false);
    });

    it('keeps an override as the target of a call with its base method signature', () => {
      expect(callTargetsFrom('overridden')).toEqual(['Types.swift:pick']);
      const target = getRelationships(result(), 'CALLS').find(
        (edge) => edge.source === 'overridden',
      )?.rel.targetId;
      expect(target).toContain('Chooser.pick');
    });
  },
);
