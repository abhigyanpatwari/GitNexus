/**
 * Swift Language Provider
 *
 * Assembles all Swift-specific ingestion capabilities into a single
 * LanguageProvider, following the Strategy pattern used by the pipeline.
 */

import { SupportedLanguages } from 'gitnexus-shared';
import { swiftRenameProvider } from './swift/rename.js';
import { SWIFT_VERSIONED_MANIFEST_RE } from '../language-config.js';
import type { NodeLabel, SymbolDefinition } from 'gitnexus-shared';
import { swiftClassExtractor } from '../class-extractors/configs/swift.js';
import { defineLanguage } from '../language-provider.js';
import { shebangClassifier } from '../utils/shebang.js';
import type { AstFrameworkPatternConfig } from '../language-provider.js';
import { typeConfig as swiftConfig } from '../type-extractors/swift.js';
import { swiftExportChecker } from '../export-detection.js';
import { SWIFT_QUERIES } from '../tree-sitter-queries.js';
import type { SyntaxNode } from '../utils/ast-helpers.js';
import { createLeadingDocDescriptionExtractor } from '../utils/ast-helpers.js';
import { createFieldExtractor } from '../field-extractors/generic.js';
import { swiftConfig as swiftFieldConfig } from '../field-extractors/configs/swift.js';
import { createMethodExtractor } from '../method-extractors/generic.js';
import { swiftMethodConfig } from '../method-extractors/configs/swift.js';
import { createVariableExtractor } from '../variable-extractors/generic.js';
import { swiftVariableConfig } from '../variable-extractors/configs/swift.js';
import { createCallExtractor } from '../call-extractors/generic.js';
import { swiftCallConfig } from '../call-extractors/configs/swift.js';
import { createSwiftCfgVisitor } from '../cfg/visitors/swift.js';
import {
  emitSwiftScopeCaptures,
  interpretSwiftImport,
  interpretSwiftTypeBinding,
  swiftBindingScopeFor,
  swiftImportOwningScope,
  swiftReceiverBinding,
  swiftMergeBindings,
  swiftArityCompatibility,
} from './swift/index.js';
import { preprocessSwiftConditionalDirectives } from './swift/conditional-directive-preprocess.js';
import { collectSwiftOverloadLabels } from './swift/overload-labels.js';
import { collectSwiftOverloadTypeFacts } from './swift/overload-type-facts.js';
import { collectSwiftCaptureSideChannel } from './swift/name-facts.js';
import { assertCloneable } from '../workers/clone-safety.js';

/** Swift init/deinit declarations have special names and Constructor label. */
const swiftExtractFunctionName = (
  node: SyntaxNode,
): { funcName: string | null; label: NodeLabel } | null => {
  if (node.type === 'init_declaration') return { funcName: 'init', label: 'Constructor' };
  if (node.type === 'deinit_declaration') return { funcName: 'deinit', label: 'Constructor' };
  return null; // fall through to generic
};

const orderSwiftSameNameTypeCandidates = ({
  callSiteFilePath,
  candidates,
}: {
  readonly typeName: string;
  readonly callSiteFilePath: string;
  readonly candidates: readonly SymbolDefinition[];
}): readonly SymbolDefinition[] | null => {
  if (!callSiteFilePath.endsWith('.swift')) return null;
  if (candidates.length <= 1) return null;
  if (!candidates.every((c) => c.type === candidates[0].type)) return null;
  if (candidates[0].type !== 'Class' && candidates[0].type !== 'Struct') return null;
  if (!candidates.every((c) => c.filePath.endsWith('.swift'))) return null;
  return [...candidates].sort(
    (a, b) => a.filePath.length - b.filePath.length || a.filePath.localeCompare(b.filePath),
  );
};

const BUILT_INS: ReadonlySet<string> = new Set([
  'print',
  'debugPrint',
  'dump',
  'fatalError',
  'precondition',
  'preconditionFailure',
  'assert',
  'assertionFailure',
  'NSLog',
  'abs',
  'min',
  'max',
  'zip',
  'stride',
  'sequence',
  'repeatElement',
  'swap',
  'withUnsafePointer',
  'withUnsafeMutablePointer',
  'withUnsafeBytes',
  'autoreleasepool',
  'unsafeBitCast',
  'unsafeDowncast',
  'numericCast',
  'type',
  'MemoryLayout',
  'map',
  'flatMap',
  'compactMap',
  'filter',
  'reduce',
  'forEach',
  'contains',
  'first',
  'last',
  'prefix',
  'suffix',
  'dropFirst',
  'dropLast',
  'sorted',
  'reversed',
  'enumerated',
  'joined',
  'split',
  'append',
  'insert',
  'remove',
  'removeAll',
  'removeFirst',
  'removeLast',
  'isEmpty',
  'count',
  'index',
  'startIndex',
  'endIndex',
  'addSubview',
  'removeFromSuperview',
  'layoutSubviews',
  'setNeedsLayout',
  'layoutIfNeeded',
  'setNeedsDisplay',
  'invalidateIntrinsicContentSize',
  'addTarget',
  'removeTarget',
  'addGestureRecognizer',
  'addConstraint',
  'addConstraints',
  'removeConstraint',
  'removeConstraints',
  'NSLocalizedString',
  'Bundle',
  'reloadData',
  'reloadSections',
  'reloadRows',
  'performBatchUpdates',
  'register',
  'dequeueReusableCell',
  'dequeueReusableSupplementaryView',
  'beginUpdates',
  'endUpdates',
  'insertRows',
  'deleteRows',
  'insertSections',
  'deleteSections',
  'present',
  'dismiss',
  'pushViewController',
  'popViewController',
  'popToRootViewController',
  'performSegue',
  'prepare',
  'DispatchQueue',
  'async',
  'sync',
  'asyncAfter',
  'Task',
  'withCheckedContinuation',
  'withCheckedThrowingContinuation',
  'sink',
  'store',
  'assign',
  'receive',
  'subscribe',
  'addObserver',
  'removeObserver',
  'post',
  'NotificationCenter',
]);

const swiftResolveContainerTypeOwner = (
  node: SyntaxNode,
): { readonly name: string; readonly label: NodeLabel } | null => {
  const owner = swiftClassExtractor.extract(node);
  return owner === null ? null : { name: owner.qualifiedName, label: owner.type };
};

export const swiftProvider = defineLanguage({
  overloadsFreeFunctions: true,
  rename: swiftRenameProvider,
  id: SupportedLanguages.Swift,
  isResolutionConfigFile: (file) => {
    const name = file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1);
    return (
      name === 'Package.swift' ||
      SWIFT_VERSIONED_MANIFEST_RE.test(name) ||
      /\.xcodeproj[\\/]project\.pbxproj$/.test(file)
    );
  },
  extensions: ['.swift'],
  ...shebangClassifier(/^swift$/),
  preprocessSource: preprocessSwiftConditionalDirectives,
  entryPointPatterns: [
    /^viewDidLoad$/,
    /^viewWillAppear$/,
    /^viewDidAppear$/,
    /^viewWillDisappear$/,
    /^viewDidDisappear$/,
    /^application\(/,
    /^scene\(/,
    /^body$/,
    /Coordinator$/,
    /^sceneDidBecomeActive$/,
    /^sceneWillResignActive$/,
    /^didFinishLaunchingWithOptions$/,
    /ViewController$/,
    /^configure[A-Z]/,
    /^setup[A-Z]/,
    /^makeBody$/,
  ],
  astFrameworkPatterns: [
    {
      framework: 'uikit',
      entryPointMultiplier: 2.5,
      reason: 'uikit-lifecycle',
      patterns: [
        'viewDidLoad',
        'viewWillAppear',
        'viewDidAppear',
        'UIViewController',
        '@IBOutlet',
        '@IBAction',
        '@objc',
      ],
    },
    {
      framework: 'swiftui',
      entryPointMultiplier: 2.8,
      reason: 'swiftui-pattern',
      patterns: [
        '@main',
        'WindowGroup',
        'ContentView',
        '@StateObject',
        '@ObservedObject',
        '@EnvironmentObject',
        '@Published',
      ],
    },
    {
      framework: 'vapor',
      entryPointMultiplier: 3.0,
      reason: 'vapor-routing',
      patterns: ['app.get', 'app.post', 'req.content.decode', 'Vapor'],
    },
  ] satisfies AstFrameworkPatternConfig[],
  treeSitterQueries: SWIFT_QUERIES,
  typeConfig: swiftConfig,
  exportChecker: swiftExportChecker,
  callExtractor: createCallExtractor(swiftCallConfig),
  fieldExtractor: createFieldExtractor(swiftFieldConfig),
  methodExtractor: createMethodExtractor({
    ...swiftMethodConfig,
    extractFunctionName: swiftExtractFunctionName,
  }),
  variableExtractor: createVariableExtractor(swiftVariableConfig),
  classExtractor: swiftClassExtractor,
  resolveContainerTypeOwner: swiftResolveContainerTypeOwner,
  // ── Swift doc comments (`///`, `/** */`) → description (issue #2270) ──
  descriptionExtractor: createLeadingDocDescriptionExtractor(),
  orderSameNameTypeCandidates: orderSwiftSameNameTypeCandidates,
  builtInNames: BUILT_INS,
  // ── Scope-based resolution hooks (RFC #909 Ring 3, issue #937). See
  //    languages/swift/ for the implementations. ──────────────────────
  emitScopeCaptures: emitSwiftScopeCaptures,
  // Keep import-name facts and overload/access facts in the same worker/cache payload.
  collectCaptureSideChannel: (filePath) => {
    const facts = collectSwiftCaptureSideChannel(filePath);
    const labels = collectSwiftOverloadLabels(filePath);
    const overloadTypes = collectSwiftOverloadTypeFacts(filePath);
    if (facts === undefined && labels === undefined && overloadTypes === undefined)
      return undefined;
    return assertCloneable({ ...facts, ...labels, ...(overloadTypes && { overloadTypes }) });
  },
  cfgVisitor: createSwiftCfgVisitor(),
  interpretImport: interpretSwiftImport,
  interpretTypeBinding: interpretSwiftTypeBinding,
  bindingScopeFor: swiftBindingScopeFor,
  importOwningScope: swiftImportOwningScope,
  receiverBinding: swiftReceiverBinding,
  mergeBindings: (_scope, bindings) => swiftMergeBindings(bindings),
  arityCompatibility: swiftArityCompatibility,
});
