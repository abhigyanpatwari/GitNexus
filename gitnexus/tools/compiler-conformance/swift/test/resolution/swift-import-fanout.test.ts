/**
 * Swift `import X` names a whole module, not a file. Resolution has to see
 * every file of X, but persisting one File -> File IMPORTS edge per file of X
 * makes the graph grow with importers x module size: a large Swift monorepo
 * whose modules are found by directory name produced millions of them.
 *
 * The persisted edge is kept only toward the files of X that declare something
 * the importer reaches, by the way Swift reaches it, and toward every file
 * whose declarations the facts do not fully model (`on-demand-imports.ts`).
 * Name resolution is unchanged; these fixtures pin both.
 */
import {
  describe,
  expect,
  it,
  getRelationships,
  useFixture,
  type PipelineResult,
} from '../../../support/fixtures.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
import { MODULE_MEMBERSHIP_REASON } from '../../../../../dist/core/graph/edge-reasons.js';
import {
  ALIASES_FIXTURE,
  OPERATORS_FIXTURE,
  DROPS_FIXTURE,
  FANOUT_LAYOUTS,
  fanoutFixture,
  IMPORTERS,
  LOCALS_IMPORTING,
  localsFixture,
  MATRIX,
  matrixFixture,
  MODULES,
  NAMES_FIXTURE,
  NEGATIVES_FIXTURE,
  SAME_NAMED_TYPES,
  SWIFT_IMPORT_REASON,
  swiftImportTargets as importTargets,
  typeFor,
  UNKNOWN_FIXTURE,
} from '../../support/fanout-fixtures.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

function importCount(result: PipelineResult): number {
  return getRelationships(result, 'IMPORTS').filter((e) => e.rel.reason === SWIFT_IMPORT_REASON)
    .length;
}

function membershipCount(result: PipelineResult): number {
  return getRelationships(result, 'IMPORTS').filter(
    (e) => e.rel.reason === MODULE_MEMBERSHIP_REASON,
  ).length;
}

/** `source->target` per edge of `type` that leaves an importer. */
function rowsFromImporters(result: PipelineResult, type: string): string[] {
  return getRelationships(result, type)
    .filter((e) => e.sourceFilePath.includes('/View'))
    .map((e) => `${e.source}@${e.sourceFilePath}->${e.target}@${e.targetFilePath}`)
    .sort(compareCodeUnits);
}

/** Name resolution is the same before and after the narrowing: these counts
 * and rows were recorded on upstream/main, before it, and must not move. */
const BASE_CALLS_FROM_IMPORTERS = 36; // x.describe() per module per importer
const BASE_ACCESSES_FROM_IMPORTERS = 36; // x.id per module per importer

/** One `render -> member` row per module per importer, to the spelled type's file. */
function expectedRows(modulePath: (m: string) => string, member: string): string[] {
  return Array.from({ length: IMPORTERS }, (_, i) =>
    [0, 1, 2].map(
      (m) =>
        `render@${modulePath('App')}/View${i}.swift->${member}@${modulePath(`Mod${m}`)}/${typeFor(m, i)}.swift`,
    ),
  )
    .flat()
    .sort(compareCodeUnits);
}

for (const layout of FANOUT_LAYOUTS) {
  describe.skipIf(!swiftAvailable)(
    `Swift import X persists used files only: ${layout.name}`,
    () => {
      const result = useFixture(layout.prefix, fanoutFixture(layout));

      it('persists one IMPORTS edge per (importer, module), not one per file of the module', () => {
        // Before: IMPORTERS x MODULES x FILES_PER_MODULE = 288.
        expect(importCount(result())).toBe(IMPORTERS * MODULES);
      });

      it('keeps exactly the files that declare the types the importer spells', () => {
        const targets = importTargets(result());
        for (let i = 0; i < IMPORTERS; i++) {
          expect(targets.get(`${layout.modulePath('App')}/View${i}.swift`)).toEqual(
            [0, 1, 2]
              .map((m) => `${layout.modulePath(`Mod${m}`)}/${typeFor(m, i)}.swift`)
              .sort(compareCodeUnits),
          );
        }
      });

      it('leaves module membership unchanged', () => {
        expect(membershipCount(result())).toBe(layout.membership);
      });

      it('resolves the same CALLS and ACCESSES from importers', () => {
        const calls = rowsFromImporters(result(), 'CALLS');
        const accesses = rowsFromImporters(result(), 'ACCESSES');
        expect(calls).toHaveLength(BASE_CALLS_FROM_IMPORTERS);
        expect(accesses).toHaveLength(BASE_ACCESSES_FROM_IMPORTERS);
        expect(calls).toEqual(expectedRows(layout.modulePath, 'describe'));
        expect(accesses).toEqual(expectedRows(layout.modulePath, 'id'));
      });
    },
  );
}

describe.skipIf(!swiftAvailable)('Swift import X: what an importer reaches', () => {
  const result = useFixture('swift-fanout-names', NAMES_FIXTURE);

  it('keeps no edge to a module the importer names nothing from', () => {
    expect(importTargets(result()).get('App/UsesModel.swift')).not.toContain('Mod1/Thing.swift');
  });

  it('keeps a type and its conformances for an importer that spells the type', () => {
    expect(importTargets(result()).get('App/UsesModel.swift')).toEqual([
      'Mod0/Model+Eq.swift',
      'Mod0/Model.swift',
    ]);
  });

  it('keeps an extension for an importer that calls its member', () => {
    expect(importTargets(result()).get('App/CallsExt.swift')).toEqual([
      'Mod0/Model+Eq.swift',
      'Mod0/Model+Ext.swift',
      'Mod0/Model.swift',
    ]);
  });

  it('treats top-level values and functions as reached by name, and a file that declares nothing as never reached', () => {
    expect(importTargets(result()).get('App/UsesConfig.swift')).toEqual(['Mod0/Config.swift']);
  });

  it('keeps the edges of an explicit `import struct` beside `import X`', () => {
    // `import struct Mod0.Other0` resolves to the module's files and is not
    // narrowed: each of them keeps its edge, whatever the file spells.
    expect(importTargets(result()).get('App/Explicit.swift')).toEqual([
      'Mod0/Config.swift',
      'Mod0/Model+Eq.swift',
      'Mod0/Model+Ext.swift',
      'Mod0/Model.swift',
      'Mod0/Notes.swift',
      'Mod0/Other.swift',
    ]);
  });
});

describe.skipIf(!swiftAvailable)('Swift import X: targets the facts cannot fully read', () => {
  const result = useFixture('swift-fanout-unknown', UNKNOWN_FIXTURE);

  it('keeps a target with a parse error for an importer that names nothing in it', () => {
    expect(importTargets(result()).get('App/E.swift')).toEqual([
      'Err/Broken.swift',
      'Err/Good.swift',
    ]);
  });

  it('keeps every edge of an `@_exported import`', () => {
    expect(importTargets(result()).get('App/Reexport.swift')).toEqual([
      'Err/Broken.swift',
      'Err/Good.swift',
      'Err/Unused.swift',
    ]);
  });
});

describe.skipIf(!swiftAvailable)('Swift import X: names that do not reach a file', () => {
  const result = useFixture('swift-fanout-negatives', NEGATIVES_FIXTURE);

  it('keeps no extension file for an importer that spells only the extended type', () => {
    expect(importTargets(result()).get('App/SpellsHolder.swift')).toEqual(['Neg/Holder.swift']);
  });

  it('keeps an enum case nested in an extension only for an importer that writes that case', () => {
    expect(importTargets(result()).get('App/OtherCase.swift')).toBeUndefined();
    expect(importTargets(result()).get('App/SameCase.swift')).toEqual([
      'Neg/Holder+Members.swift',
      'Neg/MakeKind.swift',
    ]);
  });
});

/**
 * An importer that uses a type only through a `typealias` keeps an edge to
 * the alias's file and to every file declaring what the alias stands for. No
 * CALLS or ACCESSES edge records these uses, so the IMPORTS edge is the only
 * graph evidence of the dependency.
 */
describe.skipIf(!swiftAvailable)('Swift import X: uses only through a typealias', () => {
  const result = useFixture('swift-fanout-aliases', ALIASES_FIXTURE);
  const resolvedInto = (from: string) =>
    ['CALLS', 'ACCESSES'].flatMap((type) =>
      getRelationships(result(), type)
        .filter((e) => e.sourceFilePath === from)
        .map((e) => e.targetFilePath),
    );
  // `Lib/Broken.swift` has unknown declarations: every importer of `Lib`
  // keeps it.
  it.each<[string, string, string[], string[]]>([
    ['a chain of aliases', 'Chain', ['Lib/Middle1.swift', 'Lib/Outer1.swift'], ['Lib/Deep1.swift']],
    ['a cycle of aliases', 'Cycle', ['Lib/Ping.swift'], ['Lib/Pong.swift']],
    ['an alias in a type body', 'NestedAlias', ['Lib/Svc.swift'], ['Lib/User.swift']],
    [
      'an alias in an extension',
      'ExtensionAlias',
      ['Lib/Outer+Alias.swift', 'Lib/Outer.swift'],
      ['Lib/Payload.swift'],
    ],
    [
      'an alias in a type nested in an extension',
      'ExtensionNestedAlias',
      ['Lib/Outer+Alias.swift', 'Lib/Outer.swift'],
      ['Lib/Cell.swift'],
    ],
    [
      'an alias in a file with unknown declarations',
      'UnknownAlias',
      ['Lib/Broken.swift'],
      ['Lib/Resource.swift'],
    ],
    [
      'an alias to a type nested in an extension',
      'AliasToNested',
      ['Lib/NestedTarget.swift'],
      ['Lib/Holder+Nested.swift', 'Lib/Holder.swift'],
    ],
    [
      "the aliased type's extension files",
      'AliasInit',
      ['Lib/FooAlias.swift'],
      ['Lib/Foo+Init.swift', 'Lib/Foo.swift'],
    ],
    ['an alias in a protocol body', 'ProtocolAlias', ['Lib/Service.swift'], ['Lib/Reply.swift']],
    [
      'an alias to a type of another import',
      'CrossImportAlias',
      ['Facade/Cash.swift'],
      ['Core/Money.swift'],
    ],
  ])('keeps the files behind %s', (_shape, importer, named, throughAlias) => {
    const file = `App/${importer}.swift`;
    const unknown = file === 'App/CrossImportAlias.swift' ? [] : ['Lib/Broken.swift'];
    expect(importTargets(result()).get(file)).toEqual(
      [...new Set([...named, ...throughAlias, ...unknown])].sort(compareCodeUnits),
    );
    // No resolved edge reaches the files the importer uses only through the
    // alias: the IMPORTS edge is the only graph evidence of that dependency.
    expect(resolvedInto(file).filter((target) => throughAlias.includes(target))).toEqual([]);
  });

  it('follows an alias in a type body only for an importer that reaches the type', () => {
    expect(importTargets(result()).get('Other/ModelOnly.swift')).toEqual(['Lib/Broken.swift']);
  });

  it("follows an extension's alias only for an importer that reaches the extended type", () => {
    // The extension file declares a member named `Item`, so it is kept by
    // that name; what the alias stands for is not.
    expect(importTargets(result()).get('Other/ItemOnly.swift')).toEqual([
      'Lib/Broken.swift',
      'Lib/Outer+Alias.swift',
    ]);
  });
});

/**
 * An importer that uses a type only through an overload of a standard
 * operator keeps an edge to the file declaring the overload once it uses the
 * token on an operand of one of the overload's types. No CALLS or ACCESSES
 * edge records an operator use, so the IMPORTS edge is the only graph
 * evidence of the dependency.
 */
describe.skipIf(!swiftAvailable)('Swift import X: uses only through a standard operator', () => {
  const result = useFixture('swift-fanout-operators', OPERATORS_FIXTURE);
  const resolvedInto = (from: string) =>
    ['CALLS', 'ACCESSES'].flatMap((type) =>
      getRelationships(result(), type)
        .filter((e) => e.sourceFilePath === from)
        .map((e) => e.targetFilePath),
    );

  it.each<[string, string, string[], string[]]>([
    [
      'a top-level overload on a type it spells',
      'StdOp',
      ['Op/Tok.swift', 'Op/TokEq.swift'],
      ['Op/TokEq.swift'],
    ],
    [
      'an extension overload on literals',
      'LiteralOp',
      ['Op/StringPlus.swift'],
      ['Op/StringPlus.swift'],
    ],
    [
      'a generic key-path comparison on a key-path literal',
      'KeyPathUse',
      ['Op/KeyPathEq.swift', 'Op/Model.swift'],
      ['Op/KeyPathEq.swift'],
    ],
    [
      "an `extension Array` overload on `Self`, on a function's `[Int]` result",
      'ArrayResultOp',
      ['Op/ArrayMinus.swift', 'Op/MakeInts.swift'],
      ['Op/ArrayMinus.swift'],
    ],
    [
      "an `extension Optional` overload on `Self`, on a function's `Bool?` result",
      'OptionalResultOp',
      ['Op/MakeOptional.swift', 'Op/OptionalPlus.swift'],
      ['Op/OptionalPlus.swift'],
    ],
    [
      "an `extension Dictionary` overload on `Self`, on a function's dictionary result",
      'DictionaryResultOp',
      ['Op/DictionaryPlus.swift', 'Op/MakeTable.swift'],
      ['Op/DictionaryPlus.swift'],
    ],
    [
      "an `extension Set` overload on `Self`, on a function's `Set<Int>` result",
      'SetResultOp',
      ['Op/MakeSet.swift', 'Op/SetMinus.swift'],
      ['Op/SetMinus.swift'],
    ],
    [
      "an `extension Array` overload on a function's result typed by an alias of `[Int]`",
      'AliasArrayResultOp',
      ['Op/ArrayMinus.swift', 'Op/Ints.swift', 'Op/MakeAliasedInts.swift'],
      ['Op/ArrayMinus.swift'],
    ],
    [
      "a type-body overload on a function's result typed by an alias",
      'AliasResultOp',
      ['Op/Distance.swift', 'Op/MakeMeters.swift', 'Op/Meters.swift'],
      ['Op/Distance.swift'],
    ],
    [
      "a type-body overload on a function's result",
      'TypeBodyOp',
      ['Op/MakeVec.swift', 'Op/Vec.swift'],
      ['Op/Vec.swift'],
    ],
    [
      'a generic overload on values of a conforming type',
      'GenericOp',
      ['Gen/Circle.swift', 'Gen/ShapeEq.swift'],
      ['Gen/ShapeEq.swift'],
    ],
    [
      'a protocol-extension overload on values of a conforming type',
      'ProtocolOp',
      ['Gen/Circle.swift', 'Gen/Shape.swift'],
      ['Gen/Shape.swift'],
    ],
    [
      'a protocol-extension overload in another file than the protocol',
      'OtherFileProtocolOp',
      ['Gen/Circle.swift', 'Gen/Shape+Compare.swift'],
      ['Gen/Shape+Compare.swift'],
    ],
    [
      "every overload of the token used on a member's results",
      'MemberOp',
      ['Mem/Factory.swift', 'Mem/Vec2.swift', 'Mem/Vec3.swift'],
      ['Mem/Vec2.swift', 'Mem/Vec3.swift'],
    ],
    [
      'every overload of the token used on a local of inferred type',
      'InferredLocalOp',
      ['Mem/Factory.swift', 'Mem/Vec2.swift', 'Mem/Vec3.swift'],
      ['Mem/Vec2.swift', 'Mem/Vec3.swift'],
    ],
    [
      'every overload of the token used on a local that shadows a module function',
      'ShadowOp',
      ['Mem/Factory.swift', 'Mem/MakeVec2.swift', 'Mem/Vec2.swift', 'Mem/Vec3.swift'],
      ['Mem/Vec3.swift'],
    ],
    [
      'every overload of the token used on an inferred local next to a typed operand',
      'MixedOp',
      ['Mem/Factory.swift', 'Mem/MakeVec2.swift', 'Mem/Vec2.swift', 'Mem/Vec3.swift'],
      ['Mem/Vec3.swift'],
    ],
    [
      'only the overloads on the types of operands the importer types',
      'TypedMixedOp',
      ['Mem/MakeVec2.swift', 'Mem/Vec2.swift'],
      [],
    ],
    [
      'an overload on a nominal type named like a wrapper (`Foo.Array`)',
      'QualifiedOp',
      ['Qual/Foo.swift', 'Qual/FooArrayPlus.swift'],
      ['Qual/FooArrayPlus.swift'],
    ],
    [
      'every overload of the token used on a capitalized extension member',
      'ExtMemberOp',
      ['Mem/Factory+Model.swift', 'Mem/Factory.swift', 'Mem/Vec2.swift', 'Mem/Vec3.swift'],
      ['Mem/Vec2.swift'],
    ],
    [
      'only the overload of the one type a chain of the same operator keeps',
      'SameTypeOp',
      ['Mem/Vec2.swift'],
      [],
    ],
    [
      "every overload of the token used on another operator's value of another type",
      'RetypeOp',
      ['Ret/Box.swift', 'Ret/Meter.swift'],
      ['Ret/Box.swift'],
    ],
    [
      "only the overloads on the declared result of a function of the importer's own module",
      'UpperFnOp',
      ['Mem/Vec2.swift'],
      ['Mem/Vec2.swift'],
    ],
    [
      "only the overloads on a function's declared result type",
      'ResultOp',
      ['Mem/MakeVec2.swift', 'Mem/Vec2.swift'],
      ['Mem/Vec2.swift'],
    ],
    [
      'an overload on a superclass, on values of a subclass',
      'SubclassOp',
      ['Sub/Base.swift', 'Sub/BasePlus.swift'],
      ['Sub/BasePlus.swift'],
    ],
    [
      'an overload on a type conforming to `ExpressibleByIntegerLiteral`, on integer literals',
      'LiteralTypedOp',
      ['Lit/Celsius.swift', 'Lit/CelsiusPlus.swift'],
      ['Lit/CelsiusPlus.swift'],
    ],
    [
      'an overload on a type conforming to a literal protocol through another import',
      'ChainLiteralOp',
      ['LitC/Kelvin.swift', 'LitC/KelvinPlus.swift'],
      ['LitC/KelvinPlus.swift'],
    ],
    [
      'an overload on a protocol, on values of a conforming struct',
      'ProtoConvOp',
      ['Proto/Pt.swift', 'Proto/ScalablePlus.swift'],
      ['Proto/ScalablePlus.swift'],
    ],
  ])('keeps the file of %s', (_shape, importer, kept, onlyThroughOperator) => {
    const file = `App/${importer}.swift`;
    expect(importTargets(result()).get(file)).toEqual(kept);
    expect(resolvedInto(file).filter((target) => onlyThroughOperator.includes(target))).toEqual([]);
  });

  it('keeps no superclass overload without its token, and no integer-literal overload for string literals', () => {
    expect(importTargets(result()).get('App/SubclassNoOp.swift')).toEqual(['Sub/Base.swift']);
    expect(importTargets(result()).get('App/StringLiteralOp.swift')).toBeUndefined();
  });

  it('keeps no overload on `Foo.Array` for an importer that adds standard arrays', () => {
    expect(importTargets(result()).get('App/SugarOp.swift')).toBeUndefined();
  });

  it('keeps no overload for an importer that uses its token only on operands of other types, and an `extension Optional` only by spelling `T?`', () => {
    expect(importTargets(result()).get('App/IntsOnly.swift')).toBeUndefined();
    // An optional operand is the wrapped type's: comparing a `Bool?` does
    // not reach `==` over `Opt?`. The importer applies no `+`: it keeps
    // `Op/OptionalPlus.swift` only because `Bool?` spells `Optional`, and an
    // extension that adds an operator is kept for an importer that spells
    // the extended type.
    expect(importTargets(result()).get('App/OptionalsOnly.swift')).toEqual([
      'Op/OptionalPlus.swift',
    ]);
  });
});

/**
 * Uses the facts cannot tie to a file without resolving names across files.
 * The persisted edge is dropped for them; these tests record which other
 * edge, if any, still links the importer to the file.
 */
describe.skipIf(!swiftAvailable)('Swift import X: documented drops', () => {
  const result = useFixture('swift-fanout-drops', DROPS_FIXTURE);
  const edges = (type: string, from: string) =>
    getRelationships(result(), type)
      .filter((e) => e.sourceFilePath === from)
      .map((e) => `${e.target}@${e.targetFilePath}`)
      .sort(compareCodeUnits);

  it('keeps a type-body member reached through a value of inferred type, through its CALLS and ACCESSES', () => {
    expect(importTargets(result()).get('App/Inferred.swift')).toEqual([
      'Drop/Make.swift',
      'Drop/Runner.swift',
    ]);
    expect(edges('CALLS', 'App/Inferred.swift')).toEqual([
      'makeRunner@Drop/Make.swift',
      'run@Drop/Runner.swift',
    ]);
    expect(edges('ACCESSES', 'App/Inferred.swift')).toEqual(['state@Drop/Runner.swift']);
  });

  it("keeps what sibling functions of the importer's own module type: results and parameters", () => {
    // swiftc: `Bag extension.subscript(_:)`, `Runner3.init(fast:)`.
    expect(importTargets(result()).get('Own/HelperUse.swift')).toEqual(['Chain/Bag+Index.swift']);
    expect(importTargets(result()).get('Own/LocalSetupUse.swift')).toEqual(['Chain/Runner3.swift']);
  });

  it('keeps every module file for an importer with a parse error, as main does', () => {
    // App/BrokenUse.swift is a negative fixture; App/ConformsWarn.swift is
    // valid Swift (`#warning` in a type body) that the grammar misparses.
    const module = Object.keys(DROPS_FIXTURE)
      .filter((file) => file.startsWith('Drop/'))
      .sort(compareCodeUnits);
    expect(importTargets(result()).get('App/BrokenUse.swift')).toEqual(module);
    expect(importTargets(result()).get('App/ConformsWarn.swift')).toEqual(module);
  });

  it("keeps what declarations of the importer's own module type: aliases and a superclass", () => {
    expect(importTargets(result()).get('Own/AliasUse.swift')).toEqual(['Drop/Runner.swift']);
    expect(importTargets(result()).get('Own/SelfAlias.swift')).toEqual(['Drop/Holder.swift']);
    expect(importTargets(result()).get('Own/ConvUse.swift')).toEqual([
      'Conv/Shape2.swift',
      'Conv/Shape2Plus.swift',
    ]);
  });

  it('keeps the files declaring a member applied to a value nothing types (`$0.run()`)', () => {
    expect(importTargets(result()).get('App/ClosureUse.swift')).toEqual([
      'Chain/Visit.swift',
      'Chain/Worker.swift',
    ]);
  });

  it("keeps what a written member's declared type reaches, where no edge records it", () => {
    // swiftc: `Runner3.init(fast:)`, `Worker.run()`, `Bag extension.subscript(_:)`.
    expect(importTargets(result()).get('App/PropInit.swift')).toEqual([
      'Chain/Holder3.swift',
      'Chain/Runner3.swift',
    ]);
    expect(importTargets(result()).get('App/MethodChain.swift')).toEqual([
      'Chain/Factory3.swift',
      'Chain/Worker.swift',
    ]);
    expect(importTargets(result()).get('App/MethodSubscript.swift')).toEqual([
      'Chain/Bag+Index.swift',
      'Chain/Factory3.swift',
    ]);
  });

  it('keeps the file a macro adds a peer to, and a macro module with arbitrary names', () => {
    // swiftc: `decl="Mac.(file).makeThing()"`, a peer of `@AddMaker` in Thing.swift.
    expect(importTargets(result()).get('App/MakerUse.swift')).toEqual(['Mac/Thing.swift']);
    // `@Anything` may add any name: the whole module is kept, as `main` does.
    expect(importTargets(result()).get('App/ApplyUse.swift')).toEqual([
      'Mac/Macros.swift',
      'Mac/Other.swift',
      'Mac/Thing.swift',
    ]);
  });

  it('keeps a result-builder method in an extension, called unnamed in a builder body', () => {
    // swiftc: `Sum extension.buildOptional` in Sum+Optional.swift.
    expect(importTargets(result()).get('App/BuilderUse.swift')).toEqual([
      'Drop/Sum+Optional.swift',
      'Drop/Sum.swift',
    ]);
  });

  it('keeps a type-body member reached through a member chain on a type the importer never spells', () => {
    expect(importTargets(result()).get('App/MemberChain.swift')).toEqual([
      'Drop/Holder.swift',
      'Drop/Runner.swift',
    ]);
    expect(edges('ACCESSES', 'App/MemberChain.swift')).toEqual([
      'runner@Drop/Holder.swift',
      'state@Drop/Runner.swift',
    ]);
  });

  it('keeps a superclass member reached through a subclass, also chained', () => {
    // Chained, no CALLS reaches the superclass file; spelling `Sub` reaches
    // what its inheritance clause names (swiftc: `Base.configure()`).
    expect(importTargets(result()).get('App/Inherited.swift')).toEqual([
      'Drop/Base.swift',
      'Drop/Sub.swift',
    ]);
    expect(edges('CALLS', 'App/Inherited.swift')).toEqual(['Sub@Drop/Sub.swift']);
    // Through a local, a parameter or inside a subclass, CALLS reaches the
    // superclass member, and the superclass file is kept.
    for (const importer of ['InheritedLocal', 'InheritedParam', 'InheritedInside']) {
      const file = `App/${importer}.swift`;
      expect(importTargets(result()).get(file)).toEqual(['Drop/Base.swift', 'Drop/Sub.swift']);
      expect(edges('CALLS', file)).toContain('configure@Drop/Base.swift');
    }
  });

  it("keeps an unlabelled extension subscript used on a reached function's result", () => {
    // swiftc: `label()[0]` is `String extension.subscript(_:)` in StringIndex.swift.
    expect(importTargets(result()).get('App/UnlabelledSubscript.swift')).toEqual([
      'Drop/Label.swift',
      'Drop/StringIndex.swift',
    ]);
    expect(edges('CALLS', 'App/UnlabelledSubscript.swift')).toEqual(['label@Drop/Label.swift']);
  });

  it('keeps a protocol-extension default taken only through a conformance', () => {
    // swiftc: the witness table for `S: P` takes `req` from PDefault.swift.
    expect(importTargets(result()).get('App/Conforms.swift')).toEqual([
      'Drop/P.swift',
      'Drop/PDefault.swift',
    ]);
    expect(edges('IMPLEMENTS', 'App/Conforms.swift')).toEqual(['P@Drop/P.swift']);
  });

  it('keeps the type of an implicit `.init(...)` passed to a reached function', () => {
    // swiftc: `.init(x: 1)` is `Cfg.init(x:)` in Cfg.swift, typed by `setup(_: Cfg)`.
    expect(importTargets(result()).get('App/ImplicitInit.swift')).toEqual([
      'Drop/Cfg.swift',
      'Drop/Setup.swift',
    ]);
    expect(edges('CALLS', 'App/ImplicitInit.swift')).toEqual(['setup@Drop/Setup.swift']);
  });

  /** Edges of an importer that land in `file`: none for the shapes below. */
  const landingIn = (importer: string, file: string) =>
    ['CALLS', 'ACCESSES', 'EXTENDS', 'IMPLEMENTS'].flatMap((type) =>
      edges(type, importer).filter((edge) => edge.endsWith(`@${file}`)),
    );

  it.each([
    // swiftc: `GapHolder.gapRunner` then `GapRunner.run()`; the property's
    // type is inferred from `GapRunner.shared`.
    ['a property whose type is inferred', 'GapChainMember', ['GapHolder', 'GapRunner']],
    // swiftc: `GapHolder.gapRunners` is `[GapRunner]`, so is `map { $0 }`.
    ['a closure result and a subscript', 'GapChainClosure', ['GapHolder', 'GapRunner']],
    // swiftc: `GapWrap.gapMap` and `GapWrap.gapValue` bind `T` to `GapRunner`.
    [
      'the generic results of a generic type',
      'GapChainGeneric',
      ['GapRunner', 'GapWrap', 'GapWrapHolder'],
    ],
  ])(
    'keeps the file of a member applied through %s, where no edge records it',
    (_shape, importer, kept) => {
      const file = `App/${importer}.swift`;
      expect(importTargets(result()).get(file)).toEqual(kept.map((name) => `Gap/${name}.swift`));
      expect(landingIn(file, 'Gap/GapRunner.swift')).toEqual([]);
    },
  );

  it.each([
    // swiftc: `opId` and `OpSrc.opV`, and `+` in OpVPlus.swift or `-` in
    // OpVExt.swift. A value of `OpV` also takes what extensions of it add.
    [
      'a top-level operator, through a generic function',
      'OpIdPlus',
      ['OpId', 'OpSrc', 'OpVExt', 'OpVPlus'],
      'OpVPlus',
    ],
    [
      'an extension operator, through a generic function',
      'OpIdMinus',
      ['OpId', 'OpSrc', 'OpVExt'],
      'OpVExt',
    ],
    [
      'a top-level operator, through a generic result of an array',
      'OpFirstPlus',
      ['OpId', 'OpSrc', 'OpVPlus'],
      'OpVPlus',
    ],
    [
      'an extension operator, through a generic result of an array',
      'OpFirstMinus',
      ['OpId', 'OpSrc', 'OpVExt'],
      'OpVExt',
    ],
  ])(
    'keeps the overload of %s, on a type the importer never spells',
    (_shape, importer, kept, overload) => {
      const file = `App/${importer}.swift`;
      expect(importTargets(result()).get(file)).toEqual(kept.map((name) => `Op/${name}.swift`));
      expect(landingIn(file, `Op/${overload}.swift`)).toEqual([]);
    },
  );

  it('keeps the overload of the declared result of a function called through a generic one', () => {
    // swiftc: `opMakeV`, `opId` and `+` in OpVPlus.swift.
    expect(importTargets(result()).get('App/OpIdMake.swift')).toEqual([
      'Op/OpId.swift',
      'Op/OpMake.swift',
      'Op/OpVExt.swift',
      'Op/OpVPlus.swift',
    ]);
  });

  it('keeps the protocol that declares a requirement called through a value of it', () => {
    // swiftc: `OpHost.opProviders`, `OpProvider.opMake()` and `OpWidget.opRender()`.
    const file = 'App/OpProtocolCall.swift';
    expect(importTargets(result()).get(file)).toEqual([
      'Op/OpHost.swift',
      'Op/OpProvider.swift',
      'Op/OpWidget.swift',
    ]);
    expect(landingIn(file, 'Op/OpProvider.swift')).toEqual([]);
  });

  it('keeps every file of the module for an implicit `.init(...)` of a type nothing tells', () => {
    // swiftc: `GapCfg.init(x:)` and `GapCfgDefaulted.init(a:b:)`, the element
    // type of `GapStore`'s lists, which the importer never spells.
    const module = Object.keys(DROPS_FIXTURE)
      .filter((file) => file.startsWith('Gap/'))
      .sort(compareCodeUnits);
    for (const [importer, target] of [
      ['GapInitLabels', 'Gap/GapCfg.swift'],
      ['GapInitDefaulted', 'Gap/GapCfgDefaulted.swift'],
    ] as const) {
      const file = `App/${importer}.swift`;
      expect(importTargets(result()).get(file)).toEqual(module);
      expect(landingIn(file, target)).toEqual([]);
    }
  });
});

/** CALLS that leave a matrix importer, recorded on upstream/main before the
 *  narrowing; they must not move. Most matrix uses leave no CALLS at all, so
 *  the persisted IMPORTS edge is their only record. */
const MATRIX_CALLS = [
  'f@App/U21.swift->greet@Kit/K21.swift',
  'load@App/U20.swift->showAlert@Kit/K20.swift',
  'make@App/U22.swift->Inner@Kit/K22.swift',
  'refresh@App/U28.swift->run@Kit/Aliased.swift',
  'use@App/U13.swift->helper@Kit/K13.swift',
  'use@App/U16.swift->current@Kit/Take.swift',
  'use@App/U17.swift->payload@Kit/Take.swift',
  'use@App/U18.swift->steps@Kit/Take.swift',
  'use@App/U19.swift->setPreset@Kit/Take.swift',
  'use@App/U25.swift->steps@Kit/Take.swift',
  'use@App/U5.swift->apply@Kit/Take.swift',
  'use@App/U6.swift->take@Kit/Take.swift',
  'use@App/U7.swift->extra@Kit/K7.swift',
  'use@App/U7.swift->makeUtil@Kit/Take.swift',
  'use@App/U9.swift->paint@Kit/Take.swift',
];

for (const variant of [
  { name: 'alone', module: 'Kit', extra: {} },
  {
    // A second type with the same name in the group must not change what the
    // extension files are reached through.
    name: 'beside same-named types',
    module: 'Kit',
    extra: SAME_NAMED_TYPES,
  },
]) {
  describe.skipIf(!swiftAvailable)(`Swift import X: declaration kinds, ${variant.name}`, () => {
    const result = useFixture('swift-fanout-matrix', matrixFixture(variant.module, variant.extra));
    it.each(MATRIX.map((entry, k) => ({ ...entry, k })))(
      'keeps the file of a $kind for the importer that uses only it',
      ({ k, alsoKept }) => {
        expect(importTargets(result()).get(`App/U${k}.swift`)).toEqual(
          [`K${k}.swift`, ...(alsoKept ?? [])]
            .map((file) => `${variant.module}/${file}`)
            .sort(compareCodeUnits),
        );
      },
    );
    it('keeps importer calls including the extension on the qualified Holder.Util owner', () => {
      expect(
        getRelationships(result(), 'CALLS')
          .filter((e) => e.sourceFilePath.startsWith('App/'))
          .map((e) => `${e.source}@${e.sourceFilePath}->${e.target}@${e.targetFilePath}`)
          .sort(compareCodeUnits),
      ).toEqual(MATRIX_CALLS);
    });
  });
}

describe.skipIf(!swiftAvailable)('Swift module-qualified extension methods', () => {
  const result = useFixture('swift-module-extension', {
    'Kit/Model.swift': 'public struct Item { public func shared() -> Int { 1 } }',
    'App/Decoy.swift': 'struct Decoy { func shared() -> Int { 2 } }',
    'App/Extra.swift': 'import Kit\nextension Kit.Item { func wrapped() -> Int { shared() } }',
  });

  it('resolves implicit self on the extended type despite a local method with the same name', () => {
    expect(
      getRelationships(result(), 'CALLS')
        .filter((edge) => edge.source === 'wrapped')
        .map((edge) => [edge.target, edge.targetFilePath]),
    ).toEqual([['shared', 'Kit/Model.swift']]);
  });
});

describe.skipIf(!swiftAvailable)('Swift import X: common local and member names', () => {
  const result = useFixture('swift-fanout-locals', localsFixture());

  it('keeps exactly one file per (importer, module) when every file shares member names', () => {
    // Before: IMPORTING x MODULES x FILES = 48.
    expect(importCount(result())).toBe(LOCALS_IMPORTING * MODULES);
    const targets = importTargets(result());
    for (let i = 0; i < LOCALS_IMPORTING; i++) {
      expect(targets.get(`App/Use${i}.swift`)).toEqual(
        [0, 1, 2].map((m) => `Mod${m}/Rec${m}_${i}.swift`),
      );
    }
  });
});
