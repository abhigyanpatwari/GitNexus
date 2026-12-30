import { describe, expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

const DEFAULT_IMPORTS = 'import SwiftUI\nimport SwiftData';

// Each view file names its model type only inside the property wrapper, so any
// USES edge to Svc / Product can only come from the wrapper.
const view = (name: string, property: string, imports = DEFAULT_IMPORTS) => `${imports}

struct ${name}: View {
    ${property}
    var body: some View { Text("x") }
}
`;

const views: Array<[file: string, property: string, targets: string[], imports?: string]> = [
  ['EnvView.swift', '@Environment(Svc.self) private var svc', ['Svc']],
  ['QualifiedEnvView.swift', '@Environment(Models.Svc.self) private var svc', ['Models.Svc']],
  ['GenericEnvView.swift', '@Environment(Store<Product>.self) private var svc', ['Store']],
  ['ModuleWrapperView.swift', '@SwiftUI.Environment(Svc.self) private var svc', ['Svc']],
  ['QueryView.swift', '@Query(sort: \\Product.name) private var products: [Product]', ['Product']],
  ['BareQueryView.swift', '@Query var products: [Product]', ['Product']],
  ['OptionalQueryView.swift', '@Query var products: [Product]?', []],
  ['DefaultQueryView.swift', '@Query var products: [Product] = []', []],
  ['GenericQueryView.swift', '@Query var products: Array<Product>', ['Product']],
  ['QualifiedQueryView.swift', '@Query var products: [Models.Product]', ['Models.Product']],
  ['KeyPathView.swift', '@Environment(\\.colorScheme) private var scheme', []],
  ['SelfKeyPathView.swift', '@Environment(\\.self) private var env', []],
  ['IUOQueryView.swift', '@Query var products: [Product]!', []],
  ['DoubleOptionalQueryView.swift', '@Query var products: [Product]??', []],
  ['OptionalGenericQueryView.swift', '@Query var products: Array<Product>?', []],
  ['ObservedView.swift', '@ObservedObject var vm: Svc', ['Svc']],
  ['EnvObjectView.swift', '@EnvironmentObject var vm: Svc', ['Svc']],
  ['StateObjectView.swift', '@StateObject var vm: Svc', ['Svc']],
  ['ObservedObjectView.swift', '@ObservedObject var vm: Svc?', []],
  ['StackedWrapperView.swift', '@EnvironmentObject @ObservedObject var vm: Svc', []],
  ['NoSwiftDataQueryView.swift', '@Query var products: [Product]', [], 'import SwiftUI'],
  ['NoSwiftUIEnvView.swift', '@Environment(Svc.self) var svc', [], 'import Foundation'],
];

describe.skipIf(!swiftAvailable)('Swift @Environment / @Query type dependencies', () => {
  const result = useFixture('swift-property-wrapper-deps', {
    'Models.swift': 'enum Models { final class Svc {}\n struct Product {} }',
    'Store.swift': 'class Store<T> {}',
    'Svc.swift': 'class Svc {\n    func run() {}\n}\n',
    'Product.swift': 'class Product {\n    var name = ""\n}\n',
    ...Object.fromEntries(
      views.map(([file, property, , imports]) => [
        file,
        view(file.replace('.swift', ''), property, imports),
      ]),
    ),
  });

  const custom = useFixture('swift-user-property-wrappers', {
    'Svc.swift': 'class Svc {}',
    'Product.swift': 'class Product {}',
    // User-declared wrappers that shadow the SwiftUI / SwiftData names.
    'UserWrappers.swift': `import Foundation

@propertyWrapper struct Query<T> { var wrappedValue: T }
@propertyWrapper struct Environment<T> {
    var wrappedValue: T
    init(_ t: T.Type) { fatalError() }
}
`,
    'UserWrapperView.swift': `import Foundation

struct UserWrapperView {
    @Query var products: [Product]
    @Environment(Svc.self) var svc
}
`,
  });

  const byTarget = (a: { target: string }, b: { target: string }) =>
    compareCodeUnits(a.target, b.target);

  const usesFrom = (file: string) =>
    getRelationships(result(), 'USES')
      .filter((e) => e.sourceFilePath === file)
      .map((e) => ({
        source: e.source,
        target: e.rel.targetId.split(':').at(-1),
        targetFilePath: e.targetFilePath,
      }))
      .sort(byTarget);

  it.each(views)('%s with `%s` uses exactly %j', (file, _property, targets) => {
    const expected = targets
      .map((target) => ({
        source: file.replace('.swift', ''),
        target,
        targetFilePath: `${target.split('.')[0]}.swift`,
      }))
      .sort(byTarget);
    expect(usesFrom(file)).toEqual(expected);
  });

  it.each([
    ['OptionalQueryView', 'incompatible wrapped value type'],
    ['IUOQueryView', 'incompatible wrapped value type'],
    ['DoubleOptionalQueryView', 'incompatible wrapped value type'],
    ['OptionalGenericQueryView', 'incompatible wrapped value type'],
    ['DefaultQueryView', 'unsupported wrapped-value initializer'],
    ['ObservedObjectView', 'incompatible wrapped value type'],
    ['StackedWrapperView', 'unproven wrapper composition'],
    ['NoSwiftDataQueryView', 'framework wrapper not imported'],
    ['NoSwiftUIEnvView', 'framework wrapper not imported'],
  ])('%s explains the missing edge', (file, detail) => {
    expect(result().resolutionOutcomes).toContainEqual(
      expect.objectContaining({
        kind: 'suppressed',
        reason: 'type-reference-inapplicable',
        siteKind: 'type-reference',
        filePath: `${file}.swift`,
        detail,
      }),
    );
  });

  it('user-declared Query / Environment wrappers do not make UserWrapperView use Svc or Product', () => {
    expect(getRelationships(custom(), 'USES')).toEqual([]);
    const refusals = custom().resolutionOutcomes?.filter(
      (outcome) => outcome.kind === 'suppressed' && outcome.siteKind === 'type-reference',
    );
    expect(refusals).toEqual([
      expect.objectContaining({
        reason: 'type-reference-inapplicable',
        detail: 'shadowed framework wrapper',
      }),
      expect.objectContaining({
        reason: 'type-reference-inapplicable',
        detail: 'shadowed framework wrapper',
      }),
    ]);
  });
});
