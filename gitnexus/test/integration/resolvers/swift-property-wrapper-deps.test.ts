import { describe, expect, it } from 'vitest';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';
import { getRelationships, useFixture } from './helpers.js';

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
  ['QualifiedEnvView.swift', '@Environment(Models.Svc.self) private var svc', ['Svc']],
  ['GenericEnvView.swift', '@Environment(Svc<Product>.self) private var svc', ['Svc']],
  ['ModuleWrapperView.swift', '@SwiftUI.Environment(Svc.self) private var svc', ['Svc']],
  ['QueryView.swift', '@Query(sort: \\Product.name) private var products: [Product]', ['Product']],
  ['BareQueryView.swift', '@Query var products: [Product]', ['Product']],
  ['OptionalQueryView.swift', '@Query var products: [Product]?', ['Product']],
  ['DefaultQueryView.swift', '@Query var products: [Product] = []', ['Product']],
  ['GenericQueryView.swift', '@Query var products: Array<Product>', ['Product']],
  ['QualifiedQueryView.swift', '@Query var products: [Models.Product]', ['Product']],
  ['KeyPathView.swift', '@Environment(\\.colorScheme) private var scheme', []],
  ['SelfKeyPathView.swift', '@Environment(\\.self) private var env', []],
  ['IUOQueryView.swift', '@Query var products: [Product]!', ['Product']],
  ['DoubleOptionalQueryView.swift', '@Query var products: [Product]??', ['Product']],
  ['OptionalGenericQueryView.swift', '@Query var products: Array<Product>?', ['Product']],
  ['EnvObjectView.swift', '@EnvironmentObject var vm: Svc', ['Svc']],
  ['StateObjectView.swift', '@StateObject var vm: Svc', ['Svc']],
  ['ObservedObjectView.swift', '@ObservedObject var vm: Svc?', ['Svc']],
  ['StackedWrapperView.swift', '@EnvironmentObject @ObservedObject var vm: Svc', ['Svc']],
  ['NoSwiftDataQueryView.swift', '@Query var products: [Product]', [], 'import SwiftUI'],
  ['NoSwiftUIEnvView.swift', '@Environment(Svc.self) var svc', [], 'import Foundation'],
];

describe.skipIf(!swiftAvailable)('Swift @Environment / @Query type dependencies', () => {
  const result = useFixture('swift-property-wrapper-deps', {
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
    a.target.localeCompare(b.target);

  const usesFrom = (file: string) =>
    getRelationships(result(), 'USES')
      .filter((e) => e.sourceFilePath === file)
      .map((e) => ({ source: e.source, target: e.target, targetFilePath: e.targetFilePath }))
      .sort(byTarget);

  it.each(views)('%s with `%s` uses exactly %j', (file, _property, targets) => {
    const expected = targets
      .map((target) => ({
        source: file.replace('.swift', ''),
        target,
        targetFilePath: `${target}.swift`,
      }))
      .sort(byTarget);
    expect(usesFrom(file)).toEqual(expected);
  });

  it('user-declared Query / Environment wrappers do not make UserWrapperView use Svc or Product', () => {
    expect(getRelationships(custom(), 'USES')).toEqual([]);
    const refusals = custom().resolutionOutcomes?.filter(
      (outcome) => outcome.kind === 'suppressed' && outcome.siteKind === 'type-reference',
    );
    expect(refusals).toHaveLength(2);
  });
});
