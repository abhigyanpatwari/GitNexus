import path from 'node:path';
import {
  describe,
  expect,
  it,
  FIXTURES,
  getRelationships,
  runPipelineFromRepo,
} from '../../../support/fixtures.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';

interface Program {
  name: string;
  edges: string[];
  refusals: string[];
}

const programs: Program[] = [
  {
    name: 'gate',
    edges: [
      'Qualified -> Class:Wrappers.swift:Service',
      'Real -> Class:Wrappers.swift:Service',
      'Scoped -> Class:Wrappers.swift:Service',
    ],
    refusals: [
      'Scopes.swift:3 non-framework wrapper',
      'Scopes.swift:7 shadowed framework wrapper',
      'FilePrivate.swift:2 shadowed framework wrapper',
    ],
  },
  {
    name: 'local',
    edges: ['Qualified -> Class:Local.swift:Service'],
    refusals: ['Views.swift:2 shadowed framework wrapper'],
  },
  {
    name: 'qualifier',
    edges: ['Visible -> Class:Types.swift:Service'],
    refusals: ['Views.swift:4 shadowed framework wrapper'],
  },
  {
    name: 'imports',
    edges: [],
    refusals: [
      'Conditional.swift:4 framework wrapper not imported',
      'Partial.swift:2 framework wrapper not imported',
      'Unimported.swift:1 framework wrapper not imported',
    ],
  },
  {
    name: 'operands',
    edges: [
      'Eastern -> Class:Models.swift:East.Service',
      'Western -> Class:Models.swift:West.Service',
      'Objects -> Class:Models.swift:West.Service',
      'Rows -> Class:Models.swift:East.Service',
      'Generic -> Class:Models.swift:Box',
      'NestedGeneric -> Class:Models.swift:Pair',
      'ActorConsumer -> Class:Models.swift:Worker',
      'EmptyArguments -> Class:Models.swift:West.Service',
      'EmptyArguments -> Struct:Models.swift:Product',
      'Escaped -> Class:Models.swift:West.Service',
      'EscapedImport -> Class:Models.swift:West.Service',
      'Constrained -> Class:Models.swift:Restricted',
      'Specialized -> Class:Models.swift:West.Service',
      'Valid -> Struct:Models.swift:Product',
    ],
    refusals: [
      'Bad.swift:3 type declaration not found',
      'Bad.swift:4 type declaration not found',
      'Bad.swift:5 generic argument count mismatch',
      'Bad.swift:6 type declaration not found',
      'Bad.swift:7 generic argument count mismatch',
      'Bad.swift:8 generic argument count mismatch',
      'Bad.swift:9 generic requirements not proven',
      'Bad.swift:10 type declaration not found',
      'Bad.swift:11 type declaration not found',
      'Bad.swift:12 type declaration not found',
      'Bad.swift:13 incompatible wrapped value type',
      'Bad.swift:14 object wrapper requires a class',
      'Bad.swift:15 wrapper generic argument mismatch',
      'Bad.swift:16 query sort key not proven',
      'Bad.swift:17 unproven wrapper composition',
      'Bad.swift:18 object wrapper argument binding not proven',
      'Bad.swift:19 unsupported wrapped-value initializer',
      'Bad.swift:20 unsupported wrapped-value initializer',
      'Bad.swift:21 unproven wrapper composition',
      'Bad.swift:22 expected a nominal metatype',
      'Bad.swift:23 incompatible wrapped value type',
      'Collection.swift:4 not the standard array type',
    ],
  },
  {
    name: 'visibility',
    edges: ['Visible -> Class:One.swift:DataTypes.PublicType'],
    refusals: [
      'Scopes.swift:4 metatype operand names a value',
      'Scopes.swift:6 type declaration not found',
      'Scopes.swift:7 type declaration not proven',
    ],
  },
  {
    name: 'sort-access',
    edges: ['Visible', 'VisibleInferred', 'Getter', 'Nested', 'FileLocal'].map(
      (owner) => `${owner} -> Struct:Model.swift:Product`,
    ),
    refusals: [3, 4, 5, 8].map((line) => `Views.swift:${line} query sort key not proven`),
  },
  {
    // swiftc accepts every operand of the first six rows and rejects `ClassBad`,
    // `ProtoBad`, `WhereBad` and `TwoBad`. `where` and same-type requirements,
    // and a conformance through an extension (`CondGood`, `ViaExtension`) are not
    // modelled, so their valid uses are refused rather than bound; `CondBad`
    // is rejected by swiftc because `Product` does not conform.
    name: 'generic-bounds',
    edges: [
      'Unconstrained -> Class:Models.swift:Box',
      'ClassOk -> Class:Models.swift:ClassBound',
      'ClassSelf -> Class:Models.swift:ClassBound',
      'ProtoOk -> Class:Models.swift:ProtoBound',
      'TwoOk -> Class:Models.swift:OneBound',
      'Nested -> Class:Models.swift:Pair',
    ],
    refusals: [5, 7, 8, 9, 10, 12, 14, 15, 16].map(
      (line) => `Views.swift:${line} generic requirements not proven`,
    ),
  },
  {
    // Only the property outside every `#if` is certain to be compiled.
    name: 'nested-conditions',
    edges: ['InBody -> Class:Service.swift:Service'],
    refusals: [4, 10, 17, 26].map(
      (line) => `Views.swift:${line} wrapper compilation condition unknown`,
    ),
  },
  {
    name: 'ambiguous',
    edges: [],
    refusals: ['Views.swift:2 ambiguous type declaration'],
  },
  {
    name: 'modules-project',
    edges: ['Reexport', 'ImportedRoot', 'Qualified'].map(
      (name) => `${name} -> Class:Sources/Support/Models.swift:Catalog.Service`,
    ),
    refusals: [
      'Sources/Feature/Bad.swift:4 competing imported declaration',
      'Sources/Feature/Bad.swift:6 type declaration not found',
      'Sources/Feature/Scoped.swift:3 competing imported declaration',
    ],
  },
];

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Swift))(
  'Swift wrapper source bindings',
  () => {
    it.each(programs)(
      '$name records every binding and refusal',
      async ({ name, edges, refusals }) => {
        const root = path.join(FIXTURES, 'swift-property-wrappers', name);
        const result = await runPipelineFromRepo(root, () => {}, { skipGraphPhases: true });
        const uses = getRelationships(result, 'USES').map(
          (edge) => `${edge.source} -> ${edge.rel.targetId}`,
        );
        const unresolved = new Set([
          'type declaration not found',
          'type declaration not proven',
          'generic requirements not proven',
          'query sort key not proven',
        ]);
        const drops = (result.resolutionOutcomes ?? []).flatMap((outcome) => {
          if (outcome.kind !== 'suppressed' || outcome.siteKind !== 'type-reference') return [];
          let reason = 'type-reference-inapplicable';
          if (unresolved.has(outcome.detail ?? '')) reason = 'type-reference-unresolved';
          if (outcome.detail === 'ambiguous type declaration') {
            reason = 'type-reference-ambiguous';
            expect([...outcome.candidateIds].sort(compareCodeUnits)).toEqual([
              'def:First.swift#1:0:Class:Service',
              'def:Second.swift#1:0:Class:Service',
            ]);
          }
          expect(outcome.reason).toBe(reason);
          return [`${outcome.filePath}:${outcome.range.startLine} ${outcome.detail}`];
        });
        expect(uses.sort(compareCodeUnits)).toEqual([...edges].sort(compareCodeUnits));
        expect(drops.sort(compareCodeUnits)).toEqual([...refusals].sort(compareCodeUnits));
      },
    );
  },
);
