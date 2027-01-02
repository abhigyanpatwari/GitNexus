import { projectAnnotationRoutes } from '../route-extractors/spring-annotation-project.js';
import { getKotlinParser as annotationParser } from './kotlin/query.js';
/**
 * Kotlin language provider.
 *
 * Kotlin uses named imports with JVM wildcard/member resolution and
 * Java-interop fallback. Default visibility is public (no modifier needed).
 * Heritage uses EXTENDS by default with implements-split MRO for
 * multiple interface implementation.
 */

import { SupportedLanguages } from 'gitnexus-shared';
import { kotlinRenameProvider } from './kotlin/rename.js';
import { kotlinClassIdentity } from '../class-extractors/configs/jvm.js';
import { defineLanguage } from '../language-provider.js';
import { shebangClassifier } from '../utils/shebang.js';
import { createLeadingDocDescriptionExtractor } from '../utils/ast-helpers.js';
import { assertCloneable } from '../workers/clone-safety.js';
import { kotlinTypeConfig } from '../type-extractors/jvm.js';
import { kotlinExportChecker } from '../export-detection.js';
import { appendKotlinWildcard } from './kotlin/import-wildcard.js';
import { KOTLIN_QUERIES } from '../tree-sitter-queries.js';
import type { AstFrameworkPatternConfig } from '../language-provider.js';
import type { SyntaxNode } from '../utils/ast-helpers.js';
import { createCallExtractor } from '../call-extractors/generic.js';
import { kotlinCallConfig } from '../call-extractors/configs/jvm.js';
import { createKotlinCfgVisitor } from '../cfg/visitors/kotlin.js';
import {
  getKotlinSpringMessageProducerFacts,
  getKotlinSpringNonHttpHandlerFacts,
} from './kotlin/capture-side-channel.js';
import { createFieldExtractor } from '../field-extractors/generic.js';
import { kotlinConfig } from '../field-extractors/configs/jvm.js';
import { createMethodExtractor } from '../method-extractors/generic.js';
import { kotlinMethodConfig } from '../method-extractors/configs/jvm.js';
import { kotlinMethodIdSuffix, kotlinParameters } from './kotlin/arity-metadata.js';
import { createVariableExtractor } from '../variable-extractors/generic.js';
import { kotlinVariableConfig } from '../variable-extractors/configs/jvm.js';
import {
  collectKotlinCaptureSideChannel,
  emitKotlinScopeCaptures,
  interpretKotlinImport,
  interpretKotlinTypeBinding,
  kotlinArityCompatibility,
  kotlinBindingScopeFor,
  kotlinImportOwningScope,
  kotlinMergeBindings,
  kotlinReceiverBinding,
} from './kotlin/index.js';
import { synthesizeLombokAccessors } from './kotlin/lombok-synthesizer.js';
import {
  extractKotlinRuntimeSymbolProperties,
  kotlinRuntimeSymbolStrategy,
} from './kotlin/spring-actuator.js';
import { extractKotlinSpringRoutes } from '../route-extractors/kotlin-spring.js';
import { kotlinAnnotationBinder, kotlinAnnotationFacts } from './kotlin/spring-annotation-scope.js';
import {
  extractKotlinModuleConstants,
  foldKotlinOperands,
} from '../route-extractors/kotlin-const-resolver.js';

/** Check if a Kotlin function_declaration capture is inside a class_body (i.e., a method).
 *  Kotlin grammar uses function_declaration for both top-level functions and class methods.
 *  Returns true when the captured definition node has a class_body ancestor. */
function isKotlinClassMethod(
  captureNode: { parent?: SyntaxNode | null } | null | undefined,
): boolean {
  let ancestor = captureNode?.parent;
  while (ancestor) {
    if (ancestor.type === 'class_body') return true;
    ancestor = ancestor.parent;
  }
  return false;
}

const BUILT_INS: ReadonlySet<string> = new Set([
  'println',
  'print',
  'readLine',
  'require',
  'requireNotNull',
  'check',
  'assert',
  'lazy',
  'error',
  'listOf',
  'mapOf',
  'setOf',
  'mutableListOf',
  'mutableMapOf',
  'mutableSetOf',
  'arrayOf',
  'sequenceOf',
  'also',
  'apply',
  'run',
  'with',
  'takeIf',
  'takeUnless',
  'TODO',
  'buildString',
  'buildList',
  'buildMap',
  'buildSet',
  'repeat',
  'synchronized',
  'launch',
  'async',
  'runBlocking',
  'withContext',
  'coroutineScope',
  'supervisorScope',
  'delay',
  'flow',
  'flowOf',
  'collect',
  'emit',
  'onEach',
  'catch',
  'buffer',
  'conflate',
  'distinctUntilChanged',
  'flatMapLatest',
  'flatMapMerge',
  'combine',
  'stateIn',
  'shareIn',
  'launchIn',
  'to',
  'until',
  'downTo',
  'step',
]);

/**
 * Program-boundary names for `LanguageProvider.externalReceiverNames`.
 *
 * `System` is `java.lang.System`, which Kotlin/JVM imports by default, so
 * `System.out.println(...)` reaches the JDK. `java` and `kotlin` are package
 * roots no program can declare into — the JVM refuses `java.*`, and the
 * compiler reserves `kotlin.*` for the standard library — so a fully qualified
 * `java.util.UUID.randomUUID()` is rooted outside too. A name counts only where
 * the program binds nothing by it, so an `object System` still wins.
 */
const EXTERNAL_RECEIVER_NAMES: ReadonlySet<string> = new Set(['System', 'java', 'kotlin']);

/** Imports from those same reserved roots can never resolve in-workspace. */
const isKotlinPlatformModule = (specifier: string): boolean =>
  /^(?:java|kotlin)(?:\.|$)/.test(specifier);

export const kotlinProvider = defineLanguage({
  overloadsFreeFunctions: true,
  rename: kotlinRenameProvider,
  id: SupportedLanguages.Kotlin,
  extensions: ['.kt', '.kts'],
  workspaceFormat: (name) => (name.endsWith('.kt') ? 'jvm' : null),
  // Same-package declarations are visible without an import, so no IMPORTS
  // edge leads the incremental importer walk to a caller whose binding
  // changes when a package sibling is added, renamed or deleted. Packages are
  // not tied to directories and a deleted file has no source to name its
  // package, so the group is the whole language; members are rewritten only
  // when their graph rows change (incremental/file-row-digests.ts).
  incrementalResolutionGroup: () => 'workspace',
  ...shebangClassifier(/^kotlinc?$/),
  readWorkspaceImports: (source) =>
    Array.from(source.matchAll(/^[\t ]*import\s+([a-zA-Z]\w*(?:\.(?:\w+|\*))+)/gm), (match) => ({
      name: match[1],
      isStatic: false,
      mayImportMembers: true,
    })),
  entryPointPatterns: [
    /^on(Create|Start|Resume|Pause|Stop|Destroy)$/,
    /^do[A-Z]/,
    /^create[A-Z]/,
    /^build[A-Z]/,
    /ViewModel$/,
    /^module$/,
    /Service$/,
  ],
  astFrameworkPatterns: [
    {
      framework: 'spring-kotlin',
      entryPointMultiplier: 3.2,
      reason: 'spring-kotlin-annotation',
      patterns: [
        '@RestController',
        '@Controller',
        '@GetMapping',
        '@PostMapping',
        '@RequestMapping',
      ],
    },
    {
      framework: 'jaxrs',
      entryPointMultiplier: 3.0,
      reason: 'jaxrs-annotation',
      patterns: ['@Path', '@GET', '@POST', '@PUT', '@DELETE'],
    },
    {
      framework: 'ktor',
      entryPointMultiplier: 2.8,
      reason: 'ktor-routing',
      patterns: ['routing', 'embeddedServer', 'Application.module'],
    },
    {
      framework: 'android-kotlin',
      entryPointMultiplier: 2.5,
      reason: 'android-annotation',
      patterns: ['@AndroidEntryPoint', 'AppCompatActivity', 'Fragment('],
    },
  ] satisfies AstFrameworkPatternConfig[],
  treeSitterQueries: KOTLIN_QUERIES,
  typeConfig: kotlinTypeConfig,
  exportChecker: kotlinExportChecker,
  importPathPreprocessor: appendKotlinWildcard,
  mroStrategy: 'implements-split',
  callExtractor: createCallExtractor(kotlinCallConfig),
  fieldExtractor: createFieldExtractor(kotlinConfig),
  methodExtractor: createMethodExtractor({
    ...kotlinMethodConfig,
    extractParameters: kotlinParameters,
    extractGraphIdSuffix: kotlinMethodIdSuffix,
  }),
  variableExtractor: createVariableExtractor(kotlinVariableConfig),
  classExtractor: kotlinClassIdentity.classExtractor,
  resolveContainerTypeOwner: kotlinClassIdentity.resolveContainerTypeOwner,
  builtInNames: BUILT_INS,
  externalReceiverNames: EXTERNAL_RECEIVER_NAMES,
  isExternalModuleSpecifier: isKotlinPlatformModule,

  // ── KDoc → description (issue #2270) ──
  descriptionExtractor: createLeadingDocDescriptionExtractor(),
  definitionPropertiesExtractor: extractKotlinRuntimeSymbolProperties,
  runtimeSymbolStrategy: kotlinRuntimeSymbolStrategy,

  labelOverride: (functionNode, defaultLabel) => {
    if (defaultLabel !== 'Function') return defaultLabel;
    if (isKotlinClassMethod(functionNode)) return 'Method';
    return defaultLabel;
  },

  // ── RFC #909 Ring 3: scope-based resolution hooks ──
  emitScopeCaptures: emitKotlinScopeCaptures,
  // ── #2195 PDG layer: Kotlin CFG visitor (vendored grammar) ──
  cfgVisitor: createKotlinCfgVisitor(),
  // Worker-side: snapshot companion-scope marks, package visibility, class
  // annotations, and Spring DI facts `emitKotlinScopeCaptures` just populated
  // into plain data on `ParsedFile.captureSideChannel`, so the main thread can
  // restore them via `applyCaptureSideChannel` WITHOUT a re-parse (#1983). See
  // `kotlin/capture-side-channel.ts`.
  // `assertCloneable` is a runtime identity; it makes a future non-serializable
  // value in the side-channel payload a compile error here, at the source, rather
  // than a DataCloneError at the worker boundary (#2143).
  collectCaptureSideChannel: (filePath) =>
    assertCloneable(collectKotlinCaptureSideChannel(filePath)),
  interpretImport: interpretKotlinImport,
  interpretTypeBinding: interpretKotlinTypeBinding,
  bindingScopeFor: kotlinBindingScopeFor,
  importOwningScope: kotlinImportOwningScope,
  mergeBindings: (_scope, bindings) => kotlinMergeBindings(bindings),
  receiverBinding: kotlinReceiverBinding,
  arityCompatibility: kotlinArityCompatibility,
  synthesizeStructureMembers: synthesizeLombokAccessors,

  // ── Spring decorator routes + composed path constants (#3130) ──
  extractRouteFacts: (tree, _file, lineOffset) => {
    const facts = kotlinAnnotationFacts(tree.rootNode, lineOffset);
    return facts.definitions.length || facts.requests.length ? facts : undefined;
  },
  resolveRouteFacts: projectAnnotationRoutes(annotationParser, (tree, file, lookup) => {
    return {
      routes: extractKotlinSpringRoutes(
        tree,
        file,
        kotlinAnnotationBinder(tree.rootNode, lookup),
        0,
      ),
    };
  }),
  extractDecoratorRoutes: (tree, filePath, lineOffset) =>
    extractKotlinSpringRoutes(tree, filePath, kotlinAnnotationBinder(tree.rootNode), lineOffset),
  extractModuleConstants: extractKotlinModuleConstants,
  foldRoutePathOperands: foldKotlinOperands,

  // Async messaging facts for the `springDestinations` phase. Both stores are
  // repopulated on the main thread by `applyKotlinCaptureSideChannel`, so this
  // answers for cache hits and misses alike.
  getSpringMessagingFacts: (filePath) => ({
    handlers: getKotlinSpringNonHttpHandlerFacts(filePath),
    producers: getKotlinSpringMessageProducerFacts(filePath),
  }),
  // Kotlin string literals interpolate: `"orders-$env"` and `"orders-${env}"`
  // are string templates, and a Spring property placeholder has to escape the
  // dollar (`"\${app.topic}"`). Destination resolution needs this to keep a
  // runtime template out of the address namespace.
  interpolatesStringLiterals: true,
});
