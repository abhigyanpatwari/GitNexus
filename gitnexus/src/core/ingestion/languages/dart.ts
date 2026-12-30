/**
 * Dart Language Provider
 *
 * Dart traits:
 *   - exportChecker: public if no leading underscore
 *   - Dart SDK imports (dart:*) and external packages are skipped
 *   - enclosingFunctionFinder: Dart's tree-sitter grammar places function_body
 *     as a sibling of function_signature/method_signature (not as a child).
 *     The hook resolves the enclosing function by inspecting the previous sibling.
 */

import {
  createLeadingDocDescriptionExtractor,
  FUNCTION_NODE_TYPES,
  type SyntaxNode,
} from '../utils/ast-helpers.js';
import type { NodeLabel } from 'gitnexus-shared';
import { SupportedLanguages } from 'gitnexus-shared';
import { dartRenameProvider } from './dart/rename.js';
import { createClassExtractor } from '../class-extractors/generic.js';
import { dartClassConfig } from '../class-extractors/configs/dart.js';
import { defineLanguage } from '../language-provider.js';
import { shebangClassifier } from '../utils/shebang.js';
import type { AstFrameworkPatternConfig } from '../language-provider.js';
import { typeConfig as dartConfig } from '../type-extractors/dart.js';
import { dartExportChecker } from '../export-detection.js';
import { DART_QUERIES } from '../tree-sitter-queries.js';
import { createDartCfgVisitor } from '../cfg/visitors/dart.js';
import { createFieldExtractor } from '../field-extractors/generic.js';
import { dartConfig as dartFieldConfig } from '../field-extractors/configs/dart.js';
import { createMethodExtractor } from '../method-extractors/generic.js';
import { dartMethodConfig } from '../method-extractors/configs/dart.js';
import { createVariableExtractor } from '../variable-extractors/generic.js';
import { dartVariableConfig } from '../variable-extractors/configs/dart.js';
import { createCallExtractor } from '../call-extractors/generic.js';
import { dartCallConfig } from '../call-extractors/configs/dart.js';
import {
  emitDartScopeCaptures,
  dartScopeOwnsReceivers,
  interpretDartImport,
  interpretDartTypeBinding,
  dartElementTypeOf,
  dartBindingScopeFor,
  dartImportOwningScope,
  dartReceiverBinding,
  dartMergeBindings,
  dartArityCompatibility,
} from './dart/index.js';
import { DART_BUILT_INS } from './dart/built-ins.js';
import { findFunctionBody } from './dart/captures.js';
import { collectDartCaptureSideChannel } from './dart/language-version.js';
import { assertCloneable } from '../workers/clone-safety.js';

/**
 * Resolve the enclosing function from a `function_body` node by looking at its
 * previous sibling.  In Dart's tree-sitter grammar, function_signature and
 * function_body are siblings under program or class_body, unlike most languages
 * where the function declaration wraps both.
 *
 * Extracts the function name inline — Dart uses function_signature and
 * method_signature (which wraps function_signature) as its FUNCTION_NODE_TYPES.
 */
const dartEnclosingFunctionFinder = (
  node: SyntaxNode,
): { funcName: string; label: NodeLabel } | null => {
  if (node.type !== 'function_body') return null;
  const prev = node.previousSibling;
  if (!prev || !FUNCTION_NODE_TYPES.has(prev.type)) return null;

  // method_signature wraps function_signature — unwrap to reach the name
  let target = prev;
  let label: NodeLabel = 'Function';
  if (prev.type === 'method_signature') {
    label = 'Method';
    for (let i = 0; i < prev.childCount; i++) {
      const c = prev.child(i);
      if (c?.type === 'function_signature') {
        target = c;
        break;
      }
    }
  }
  const funcName = target.childForFieldName?.('name')?.text ?? null;
  return funcName ? { funcName, label } : null;
};

/** Local function bodies can be the last child of several grammar wrappers. */
function hasFollowingCodeOnLine(body: SyntaxNode): boolean {
  const row = body.endPosition.row;
  let current: SyntaxNode | null = body;
  while (current?.endPosition.row === row) {
    const next: SyntaxNode | null = current.nextNamedSibling;
    if (next === null) {
      current = current.parent;
      continue;
    }
    if (next.startPosition.row !== row) return false;
    if (!next.isExtra) return true;
    current = next;
  }
  return false;
}

export const dartProvider = defineLanguage({
  rename: dartRenameProvider,
  id: SupportedLanguages.Dart,
  extensions: ['.dart'],
  ...shebangClassifier(/^dart$/),
  entryPointPatterns: [
    /^main$/,
    /^build$/,
    /^createState$/,
    /^initState$/,
    /^dispose$/,
    /^didChangeDependencies$/,
    /^didUpdateWidget$/,
    /^runApp$/,
    /^onEvent$/,
    /^mapEventToState$/,
  ],
  astFrameworkPatterns: [
    {
      framework: 'flutter',
      entryPointMultiplier: 2.5,
      reason: 'flutter-widget',
      patterns: [
        'StatelessWidget',
        'StatefulWidget',
        'BuildContext',
        'Widget build',
        'ChangeNotifier',
        'GetxController',
        'Cubit<',
        'Bloc<',
        'ConsumerWidget',
      ],
    },
    {
      framework: 'riverpod',
      entryPointMultiplier: 2.8,
      reason: 'riverpod-pattern',
      patterns: ['@riverpod', 'ref.watch', 'ref.read', 'AsyncNotifier', 'Notifier'],
    },
  ] satisfies AstFrameworkPatternConfig[],
  treeSitterQueries: DART_QUERIES,
  typeConfig: dartConfig,
  exportChecker: dartExportChecker,
  callExtractor: createCallExtractor(dartCallConfig),
  fieldExtractor: createFieldExtractor(dartFieldConfig),
  methodExtractor: createMethodExtractor(dartMethodConfig),
  definitionEndPosition: (node, label) => {
    if (
      (label === 'Function' && node.type === 'function_signature') ||
      (label === 'Method' && node.type === 'method_signature')
    ) {
      const body = findFunctionBody(node);
      if (!body || !hasFollowingCodeOnLine(body)) return body?.endPosition;
      return { ...body.endPosition, sharedLineSource: [node.startIndex, body.endIndex] as const };
    }
    return undefined;
  },
  variableExtractor: createVariableExtractor(dartVariableConfig),
  classExtractor: createClassExtractor(dartClassConfig),
  // ── Dartdoc (`///`) → description (issue #2270) ──
  descriptionExtractor: createLeadingDocDescriptionExtractor(),
  enclosingFunctionFinder: dartEnclosingFunctionFinder,
  builtInNames: DART_BUILT_INS,

  // ── Scope-based resolution hooks (RFC #909 Ring 3, issue #939) ──────────────
  // Parsing-side surface consumed by `ScopeExtractor` once per file. The
  // emit-side `ScopeResolver` lives in `dart/scope-resolver.ts`; the same
  // function references flow through both interfaces.
  emitScopeCaptures: emitDartScopeCaptures,
  // Keep package-version sensitivity and the calls that produce indexed
  // receivers across worker serialization and durable cache replay.
  collectCaptureSideChannel: (filePath) => assertCloneable(collectDartCaptureSideChannel(filePath)),
  // Dart's `ownsReceivers` masks FIELD NAMES a member body rebinds, not `this`
  // (which Dart binds lexically in every closure form, so there is nothing to
  // own). See `dartShadowedFieldsCapture` in `dart/captures.ts` for why the
  // read side needs the mask and what it deliberately does not cover.
  scopeOwnsReceivers: dartScopeOwnsReceivers,
  cfgVisitor: createDartCfgVisitor(),
  interpretImport: interpretDartImport,
  interpretTypeBinding: interpretDartTypeBinding,
  // The `await` route for an awaited call-result binding (`final x = await
  // f()`), read by the extractor's chain follow; the resolver gets the same
  // function (`dart/scope-resolver.ts`). See `dartElementTypeOf`.
  elementTypeOf: dartElementTypeOf,
  bindingScopeFor: dartBindingScopeFor,
  importOwningScope: dartImportOwningScope,
  receiverBinding: dartReceiverBinding,
  mergeBindings: (_scope, bindings) => dartMergeBindings(bindings),
  arityCompatibility: dartArityCompatibility,
});
