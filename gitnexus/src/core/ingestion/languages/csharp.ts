/**
 * C# language provider.
 *
 * C# uses named imports (using directives), modifier-based export detection,
 * and an implements-split MRO strategy for multiple interface implementation.
 * Interface names follow the I-prefix convention (e.g., IDisposable).
 */

import { CSHARP_INVOCABLE_FIELD_QUERIES, skipEventHandlerDefinition } from './csharp/query.js';
import { SupportedLanguages } from 'gitnexus-shared';
import { collectExtensionFacts } from './csharp/extension-facts.js';
import { preprocessCsharpConditionalDirectives } from './csharp/conditional-directive-preprocess.js';
import { csharpConsulConfig, csharpConsulEndpoints } from './csharp/consul.js';
import { csharpTupleOverride } from './csharp/tuple-overrides.js';
import { withCsharpConstructorIds } from './csharp/constructor-signatures.js';
import { csharpRenameProvider } from './csharp/rename.js';
import { createCollisionQualifiedClassExtractor } from '../class-extractors/collision-qualified.js';
import { csharpClassConfig } from '../class-extractors/configs/csharp.js';
import { defineLanguage } from '../language-provider.js';
import { typeConfig as csharpConfig } from '../type-extractors/csharp.js';
import { csharpExportChecker } from '../export-detection.js';
import { recoverNativeTypeParameters } from './csharp/generic-parameter-recovery.js';
import { CSHARP_QUERIES } from '../tree-sitter-queries.js';
import { createLeadingDocDescriptionExtractor } from '../utils/ast-helpers.js';
import type { AstFrameworkPatternConfig } from '../language-provider.js';
import { createCallExtractor } from '../call-extractors/generic.js';
import { csharpCallConfig } from '../call-extractors/configs/csharp.js';
import { createFieldExtractor } from '../field-extractors/generic.js';
import { csharpConfig as csharpFieldConfig } from '../field-extractors/configs/csharp.js';
import { createMethodExtractor } from '../method-extractors/generic.js';
import { csharpMethodConfig } from '../method-extractors/configs/csharp.js';
import { createVariableExtractor } from '../variable-extractors/generic.js';
import { csharpVariableConfig } from '../variable-extractors/configs/csharp.js';
import { collectCsharpIndexerBases } from './csharp/indexer-bases.js';
import { isCsharpResolutionConfigFile } from './csharp/constructor-projects.js';
import { createCsharpCfgVisitor } from '../cfg/visitors/csharp.js';
import {
  emitCsharpScopeCaptures,
  interpretCsharpImport,
  interpretCsharpTypeBinding,
  csharpBindingScopeFor,
  csharpImportOwningScope,
  csharpMergeBindings,
  csharpReceiverBinding,
  csharpArityCompatibility,
  resolveCsharpImportTarget,
} from './csharp/index.js';

const BUILT_INS: ReadonlySet<string> = new Set([
  'Console',
  'WriteLine',
  'ReadLine',
  'Write',
  'Task',
  'Run',
  'Wait',
  'WhenAll',
  'WhenAny',
  'FromResult',
  'Delay',
  'ContinueWith',
  'ConfigureAwait',
  'GetAwaiter',
  'GetResult',
  'ToString',
  'GetType',
  'Equals',
  'GetHashCode',
  'ReferenceEquals',
  'Add',
  'Remove',
  'Contains',
  'Clear',
  'Count',
  'Any',
  'All',
  'Where',
  'Select',
  'SelectMany',
  'OrderBy',
  'OrderByDescending',
  'GroupBy',
  'First',
  'FirstOrDefault',
  'Single',
  'SingleOrDefault',
  'Last',
  'LastOrDefault',
  'ToList',
  'ToArray',
  'ToDictionary',
  'AsEnumerable',
  'AsQueryable',
  'Aggregate',
  'Sum',
  'Average',
  'Min',
  'Max',
  'Distinct',
  'Skip',
  'Take',
  'String',
  'Format',
  'IsNullOrEmpty',
  'IsNullOrWhiteSpace',
  'Concat',
  'Join',
  'Trim',
  'TrimStart',
  'TrimEnd',
  'Split',
  'Replace',
  'StartsWith',
  'EndsWith',
  'Convert',
  'ToInt32',
  'ToDouble',
  'ToBoolean',
  'ToByte',
  'Math',
  'Abs',
  'Ceiling',
  'Floor',
  'Round',
  'Pow',
  'Sqrt',
  'Dispose',
  'Close',
  'TryParse',
  'Parse',
  'AddRange',
  'RemoveAt',
  'RemoveAll',
  'FindAll',
  'Exists',
  'TrueForAll',
  'ContainsKey',
  'TryGetValue',
  'AddOrUpdate',
  'Throw',
  'ThrowIfNull',
]);

/**
 * Program-boundary names for `LanguageProvider.externalReceiverNames`, read
 * against a dropped receiver's base (`System.Console.WriteLine(...)`) and
 * against the type a receiver chain ends at (`this.data.Keys` with
 * `Dictionary<string, User> data`). Kept out of `BUILT_INS`, which also
 * filters callee names.
 *
 * `System` is the BCL's root namespace. These two-argument collection types
 * retain their outer name at capture rather than reducing to one element type,
 * so they reach a receiver position spelled as themselves. `string`
 * is a keyword alias of `System.String` and cannot be declared by a program.
 * A program type or binding by any of these names still wins.
 */
const EXTERNAL_RECEIVER_NAMES: ReadonlySet<string> = new Set([
  'System',
  'Dictionary',
  'SortedDictionary',
  'SortedList',
  'ConcurrentDictionary',
  'ReadOnlyDictionary',
  'IDictionary',
  'IReadOnlyDictionary',
  'string',
]);

const csharpClassIdentity = createCollisionQualifiedClassExtractor(csharpClassConfig);

export const csharpProvider = defineLanguage({
  overrideSignature: csharpTupleOverride,
  rename: csharpRenameProvider,
  id: SupportedLanguages.CSharp,
  consulConfig: csharpConsulConfig,
  consulEndpoints: csharpConsulEndpoints,
  isResolutionConfigFile: isCsharpResolutionConfigFile,
  extensions: ['.cs'],
  // Same-namespace types are visible without a `using`, so no IMPORTS edge
  // leads the incremental importer walk to a caller whose binding changes
  // when a namespace sibling is added, renamed or deleted. A namespace spans
  // directories and a deleted file has no source to name its namespace, so
  // the group is the whole language; members are rewritten only when their
  // graph rows change (incremental/file-row-digests.ts).
  incrementalResolutionGroup: () => 'workspace',
  entryPointPatterns: [
    /^(Get|Post|Put|Delete|Patch)/,
    /Action$/,
    /^On[A-Z]/,
    /Async$/,
    /^Configure$/,
    /^ConfigureServices$/,
    /^Handle$/,
    /^Execute$/,
    /^Invoke$/,
    /^Map[A-Z]/,
    /Service$/,
    /^Seed/,
  ],
  astFrameworkPatterns: [
    {
      framework: 'aspnet',
      entryPointMultiplier: 3.2,
      reason: 'aspnet-attribute',
      patterns: [
        '[ApiController]',
        '[HttpGet]',
        '[HttpPost]',
        '[HttpPut]',
        '[HttpDelete]',
        '[Route]',
        '[Authorize]',
        '[AllowAnonymous]',
      ],
    },
    {
      framework: 'signalr',
      entryPointMultiplier: 2.8,
      reason: 'signalr-attribute',
      patterns: ['[HubMethodName]', ': Hub', ': Hub<'],
    },
    {
      framework: 'blazor',
      entryPointMultiplier: 2.5,
      reason: 'blazor-attribute',
      patterns: ['@page', '[Parameter]', '@inject'],
    },
    {
      framework: 'efcore',
      entryPointMultiplier: 2.0,
      reason: 'efcore-pattern',
      patterns: ['DbContext', 'DbSet<', 'OnModelCreating'],
    },
  ] satisfies AstFrameworkPatternConfig[],
  treeSitterQueries: CSHARP_QUERIES + CSHARP_INVOCABLE_FIELD_QUERIES,
  shouldSkipDefinitionCapture: skipEventHandlerDefinition,
  typeConfig: csharpConfig,
  exportChecker: csharpExportChecker,
  mroStrategy: 'implements-split',
  callExtractor: createCallExtractor(csharpCallConfig),
  fieldExtractor: createFieldExtractor(csharpFieldConfig),
  methodExtractor: withCsharpConstructorIds(createMethodExtractor(csharpMethodConfig)),
  variableExtractor: createVariableExtractor(csharpVariableConfig),
  classExtractor: csharpClassIdentity.classExtractor,
  resolveContainerTypeOwner: csharpClassIdentity.resolveContainerTypeOwner,
  // ── XML doc comments (`///`) → description (issue #2270) ──
  descriptionExtractor: createLeadingDocDescriptionExtractor(),
  builtInNames: BUILT_INS,
  externalReceiverNames: EXTERNAL_RECEIVER_NAMES,

  // ── RFC #909 Ring 3: scope-based resolution hooks (RFC §5) ──────────
  // C# is the second migration after Python. See ./csharp/index.ts for
  // the full per-hook rationale and the canonical capture vocabulary
  // in ./csharp/query.ts (CSHARP_SCOPE_QUERY constant).
  preprocessSource: preprocessCsharpConditionalDirectives,
  recoverParseTree: recoverNativeTypeParameters,
  emitScopeCaptures: emitCsharpScopeCaptures,
  collectCaptureSideChannel(filePath) {
    const extensions = collectExtensionFacts(filePath);
    const indexers = collectCsharpIndexerBases(filePath);
    if (!extensions) return indexers;
    if (!indexers) return extensions;
    return { ...extensions, ...indexers };
  },
  cfgVisitor: createCsharpCfgVisitor(),
  interpretImport: interpretCsharpImport,
  interpretTypeBinding: interpretCsharpTypeBinding,
  bindingScopeFor: csharpBindingScopeFor,
  importOwningScope: csharpImportOwningScope,
  mergeBindings: (_scope, bindings) => csharpMergeBindings(bindings),
  receiverBinding: csharpReceiverBinding,
  arityCompatibility: csharpArityCompatibility,
  resolveImportTarget: resolveCsharpImportTarget,
});
