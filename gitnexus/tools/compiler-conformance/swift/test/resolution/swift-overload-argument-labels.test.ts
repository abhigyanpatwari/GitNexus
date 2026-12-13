/**
 * #4571 — Swift overloaded calls on an explicit receiver must disambiguate
 * via argument labels when arity alone leaves multiple candidates.
 */
import { describe, it, expect, getRelationships, useFixture } from '../../../support/fixtures.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

const FILE = 'src/app.swift';

const SOURCE = `class Service {
    func load(id: Int) -> Int { return id }
    func load(name: String) -> Int { return 0 }
    func load(_ raw: Double) -> Int { return 1 }

    func send(to recipient: String) -> Int { return 1 }
    func send(cc count: Int) -> Int { return count }

    func fetch(id: Int, cache: Bool = true) -> Int { return id }
    func fetch(tag: String) -> Int { return 0 }

    func ping(id: Int) -> Int { return id }
    func ping(id: String) -> Int { return 0 }
}

func runById(svc: Service) -> Int {
    return svc.load(id: 1)
}

func runUnlabeled(svc: Service) -> Int {
    return svc.load(42.0)
}

func runExternalLabel(svc: Service) -> Int {
    return svc.send(cc: 2)
}

func runDefaulted(svc: Service) -> Int {
    return svc.fetch(id: 7)
}

func runCC(svc: Service) { svc.route(cc: "a") }
func runPlain(svc: Service) { svc.route("b") }
func runWrongLabel(svc: Service) { svc.route(bcc: "c") }

func runAmbiguousLabel(svc: Service) -> Int {
    return svc.ping(id: 9)
}

class Widget {
    init(from value: Int) {}
    init(with value: Int) {}
}
func buildFrom() -> Widget { Widget(from: 1) }
func buildWith() -> Widget { Widget(with: 2) }
`;

describe.skipIf(!swiftAvailable)(
  'Swift explicit-receiver overload label disambiguation (#4571)',
  () => {
    const result = useFixture(
      'swift-4571',
      {
        [FILE]: SOURCE,
        'To.swift': 'extension Service { func route(to recipient: String) {} }',
        'CC.swift': 'extension Service { func route(cc recipient: String) {} }',
        'Plain.swift': 'extension Service { func route(_ recipient: String) {} }',
      },
      { skipGraphPhases: true },
    );

    function callTargetsFrom(callerName: string): string[] {
      return getRelationships(result(), 'CALLS')
        .filter((edge) => edge.source === callerName)
        .map((edge) => edge.rel.targetId);
    }

    it('links labeled initializer calls to the type even with two same-arity init declarations', () => {
      expect(callTargetsFrom('buildFrom')).toEqual([`Class:${FILE}:Widget`]);
      expect(callTargetsFrom('buildWith')).toEqual([`Class:${FILE}:Widget`]);
    });

    it('disambiguates same-arity labeled overloads (svc.load(id: 1))', () => {
      expect(callTargetsFrom('runById')).toEqual([`Function:${FILE}:Service.load#1~Int`]);
    });

    it('disambiguates unlabeled overload from labeled overloads (svc.load(42.0))', () => {
      expect(callTargetsFrom('runUnlabeled')).toEqual([`Function:${FILE}:Service.load#1~Double`]);
    });

    it('uses the external parameter label rather than the internal name (svc.send(cc:))', () => {
      expect(callTargetsFrom('runExternalLabel')).toEqual([`Function:${FILE}:Service.send#1~Int`]);
    });

    it('matches labeled call when trailing defaulted parameter is omitted (svc.fetch(id:))', () => {
      expect(callTargetsFrom('runDefaulted')).toEqual([`Function:${FILE}:Service.fetch#2`]);
    });

    it('keeps overloads with identical arity and identical label suppressed', () => {
      expect(callTargetsFrom('runAmbiguousLabel')).toEqual([]);
    });

    it('narrows identical-type overloads by external label alone', () => {
      expect(callTargetsFrom('runCC')).toEqual(['Function:CC.swift:Service.route#1']);
      expect(callTargetsFrom('runPlain')).toEqual(['Function:Plain.swift:Service.route#1']);
      expect(callTargetsFrom('runWrongLabel')).toEqual([]);
    });
  },
);
