import { goRenameProvider } from './go/rename.js';
/**
 * Go Language Provider
 *
 * Assembles all Go-specific ingestion capabilities into a single
 * LanguageProvider, following the Strategy pattern used by the pipeline.
 *
 * Key Go traits:
 *   - callRouter: present (Go method calls may need routing)
 */

import { SupportedLanguages } from 'gitnexus-shared';
import { createClassExtractor } from '../class-extractors/generic.js';
import { goClassConfig } from '../class-extractors/configs/go.js';
import { createLeadingDocDescriptionExtractor } from '../utils/ast-helpers.js';
import { createGoCfgVisitor } from '../cfg/visitors/go.js';
import { defineLanguage } from '../language-provider.js';
import { typeConfig as goConfig } from '../type-extractors/go.js';
import { goExportChecker } from '../export-detection.js';
import { GO_QUERIES } from '../tree-sitter-queries.js';
import { GO_RECEIVER_BASES } from './go/query.js';
import type { AstFrameworkPatternConfig } from '../language-provider.js';
import { createFieldExtractor } from '../field-extractors/generic.js';
import { goConfig as goFieldConfig } from '../field-extractors/configs/go.js';
import { createMethodExtractor } from '../method-extractors/generic.js';
import { goMethodConfig } from '../method-extractors/configs/go.js';
import { createVariableExtractor } from '../variable-extractors/generic.js';
import { goVariableConfig } from '../variable-extractors/configs/go.js';
import { extractKratosRoutes } from './go/kratos-routes.js';
import { resolveGoRouteHandler } from './go/route-handler.js';
import { collectGoConstantCaptures } from './go/constant-captures.js';
import { extractGoRouteFacts, resolveGoRouteFacts } from './go/route-facts.js';
import { readWorkspacePackage, readWorkspaceImports } from './go/workspace.js';
import { goPackageDir } from './go/package-clause.js';
import { isGoResolutionConfigFile } from './go/resolution-config-files.js';
import { createCallExtractor } from '../call-extractors/generic.js';
import { goCallConfig } from '../call-extractors/configs/go.js';
import {
  emitGoScopeCaptures,
  goArityCompatibility,
  goBindingScopeFor,
  goImportOwningScope,
  goReceiverBinding,
  interpretGoImport,
  interpretGoTypeBinding,
} from './go/index.js';

const GO_BUILT_INS: ReadonlySet<string> = new Set([
  // built-in functions
  'make',
  'new',
  'len',
  'cap',
  'append',
  'copy',
  'delete',
  'close',
  'panic',
  'recover',
  'print',
  'println',
  'complex',
  'real',
  'imag',
  'clear',
  'min',
  'max',
  // built-in types
  'error',
  'bool',
  'string',
  'int',
  'int8',
  'int16',
  'int32',
  'int64',
  'uint',
  'uint8',
  'uint16',
  'uint32',
  'uint64',
  'uintptr',
  'float32',
  'float64',
  'complex64',
  'complex128',
  'byte',
  'rune',
  'any',
  'comparable',
  // built-in values
  'true',
  'false',
  'nil',
  'iota',
]);

export const goProvider = defineLanguage({
  rename: goRenameProvider,
  id: SupportedLanguages.Go,
  extensions: ['.go'],
  workspaceFormat: (name) => (name.endsWith('.go') && !name.endsWith('_test.go') ? 'gomod' : null),
  // Package members resolve without imports. Include internal/external test
  // packages conservatively for invalidation, including when a file is gone.
  readWorkspacePackage,
  readWorkspaceImports,
  incrementalResolutionGroup: goPackageDir,
  isResolutionConfigFile: isGoResolutionConfigFile,
  entryPointPatterns: [/Handler$/, /^Serve/, /^New[A-Z]/, /^Make[A-Z]/],
  astFrameworkPatterns: [
    {
      framework: 'go-http',
      entryPointMultiplier: 2.5,
      reason: 'go-http-handler',
      patterns: [
        'http.Handler',
        'http.HandlerFunc',
        'ServeHTTP',
        'http.ResponseWriter',
        'http.Request',
      ],
    },
    {
      framework: 'gin',
      entryPointMultiplier: 3.0,
      reason: 'gin-handler',
      patterns: ['gin.Context', 'gin.Default', 'gin.New'],
    },
    {
      framework: 'echo',
      entryPointMultiplier: 3.0,
      reason: 'echo-handler',
      patterns: ['echo.Context', 'echo.New'],
    },
    {
      framework: 'fiber',
      entryPointMultiplier: 3.0,
      reason: 'fiber-handler',
      patterns: ['fiber.Ctx', 'fiber.New', 'fiber.App'],
    },
    {
      framework: 'go-grpc',
      entryPointMultiplier: 2.8,
      reason: 'grpc-service',
      patterns: ['grpc.Server', 'RegisterServer', 'pb.Unimplemented'],
    },
  ] satisfies AstFrameworkPatternConfig[],
  treeSitterQueries: `${GO_QUERIES}
; Only a package type can own receiver methods.
(source_file (type_declaration
  (type_spec name: (type_identifier) @name
    type: ${GO_RECEIVER_BASES}) @definition.class))
`,
  typeConfig: goConfig,
  providesStructuralMethodImplementations: true,
  exportChecker: goExportChecker,
  callExtractor: createCallExtractor(goCallConfig),
  fieldExtractor: createFieldExtractor(goFieldConfig),
  methodExtractor: createMethodExtractor(goMethodConfig),
  resolveDetachedOwnerName: (node) =>
    node.type === 'method_declaration' ? goMethodConfig.extractOwnerName?.(node) : undefined,
  variableExtractor: createVariableExtractor(goVariableConfig),
  classExtractor: createClassExtractor(goClassConfig),
  // ── godoc (`//` leading comments) → description (issue #2270). Build/tool
  //    directives (//go:…, // +build, //nolint, //line) are not documentation. ──
  descriptionExtractor: createLeadingDocDescriptionExtractor({
    lineCommentPrefixes: ['//'],
    lineDirectivePrefixes: ['//go:', '// +build', '//nolint', '//line'],
    // #2837: Go type declarations anchor on the `type_spec`, whose
    // `previousNamedSibling` is null for the ordinary `type T struct{…}` form —
    // the godoc comment is a sibling of the enclosing `type_declaration`, one
    // level up. Without this the doc silently vanished for EVERY Go struct and
    // interface (measured: pre-#2837 `desc=YES`, post `none`), taking #2270's
    // description out of both the embedding header and the FTS column.
    // Functions/methods are unaffected — they anchor on their own declaration
    // node, which does carry the comment as a previous sibling.
    wrapperNodeTypes: ['type_declaration'],
  }),
  builtInNames: GO_BUILT_INS,
  resolveRouteHandler: resolveGoRouteHandler,
  extractDecoratorRoutes: extractKratosRoutes,
  // One config-free collection for direct engines and wrapper-package roots.
  extractRouteFacts: extractGoRouteFacts,
  resolveRouteFacts: resolveGoRouteFacts,

  // ── RFC #909 Ring 3: scope-based resolution hooks ──────────
  emitScopeCaptures: emitGoScopeCaptures,
  collectCaptureSideChannel: collectGoConstantCaptures,
  cfgVisitor: createGoCfgVisitor(),
  interpretImport: interpretGoImport,
  interpretTypeBinding: interpretGoTypeBinding,
  bindingScopeFor: goBindingScopeFor,
  importOwningScope: goImportOwningScope,
  receiverBinding: goReceiverBinding,
  arityCompatibility: goArityCompatibility,
  // resolveImportTarget lives on ScopeResolver (4-param signature),
  // not on LanguageProvider (2-param signature). See go/scope-resolver.ts.
});
