/**
 * Vue language provider.
 *
 * Vue SFCs are preprocessed by extracting the <script> / <script setup>
 * block content, which is then parsed as TypeScript or TSX. This provider reuses
 * nearly all TypeScript infrastructure — queries, type config, field
 * extraction, and named binding extraction.
 *
 * Export detection for <script setup> is handled directly in the parse
 * worker (all top-level bindings are implicitly exported). The export
 * checker here is used as fallback for non-setup <script> blocks.
 */

import { SupportedLanguages } from 'gitnexus-shared';
import { isBuiltin } from 'node:module';
import {
  vueClassConfig,
  resolveTsJsContainerTypeOwner,
  createTsJsClassExtractor,
} from '../class-extractors/configs/typescript-javascript.js';
import { defineLanguage } from '../language-provider.js';
import { typeConfig as typescriptConfig } from '../type-extractors/typescript.js';
import { tsExportChecker } from '../export-detection.js';
import { TYPESCRIPT_QUERIES } from '../tree-sitter-queries.js';
import { typescriptFieldExtractor } from '../field-extractors/typescript.js';
import {
  BUILT_INS as TS_BUILT_INS,
  EXTERNAL_RECEIVER_NAMES as TS_EXTERNAL_RECEIVER_NAMES,
  typescriptProvider,
} from './typescript.js';
import { createVariableExtractor } from '../variable-extractors/generic.js';
import { typescriptVariableConfig } from '../variable-extractors/configs/typescript-javascript.js';
import { createCallExtractor } from '../call-extractors/generic.js';
import { typescriptCallConfig } from '../call-extractors/configs/typescript-javascript.js';
import { typescriptMethodConfig } from '../method-extractors/configs/typescript-javascript.js';
import {
  interpretTsImport,
  interpretTsTypeBinding,
  tsBindingScopeFor,
  tsImportOwningScope,
  tsReceiverBinding,
  typescriptMergeBindings,
  typescriptArityCompatibility,
  resolveTsImportTarget,
} from './typescript/index.js';
import { emitVueScopeCaptures } from './vue/captures.js';
import { extractFrameworkRouteFacts } from './typescript/framework-constant-paths.js';
import { requestLocations } from '../route-extractors/request-site.js';
import { getTsParser } from './typescript/query.js';
import { createTypeScriptCfgVisitor } from '../cfg/visitors/typescript.js';
import { vueRenameProvider } from './vue/rename.js';
import { extractVueScript } from '../vue-sfc-extractor.js';
import {
  isJsResolutionConfigFile,
  jsResolutionConfigFilesRead,
} from './typescript/resolution-config-files.js';

const VUE_SPECIFIC_BUILT_INS = [
  'ref',
  'reactive',
  'computed',
  'watch',
  'watchEffect',
  'onMounted',
  'onUnmounted',
  'onBeforeMount',
  'onBeforeUnmount',
  'onUpdated',
  'onBeforeUpdate',
  'nextTick',
  'defineProps',
  'defineEmits',
  'defineExpose',
  'defineOptions',
  'defineSlots',
  'defineModel',
  'withDefaults',
  'toRef',
  'toRefs',
  'unref',
  'isRef',
  'shallowRef',
  'triggerRef',
  'provide',
  'inject',
  'useSlots',
  'useAttrs',
] as const;

const VUE_BUILT_INS: ReadonlySet<string> = new Set([...TS_BUILT_INS, ...VUE_SPECIFIC_BUILT_INS]);

const vueClassExtractor = createTsJsClassExtractor(vueClassConfig);

export const vueProvider = defineLanguage({
  id: SupportedLanguages.Vue,
  rename: vueRenameProvider,
  referenceSourceText: (sourceText) => extractVueScript(sourceText)?.scriptContent,
  extensions: ['.vue'],
  isResolutionConfigFile: isJsResolutionConfigFile,
  readResolutionConfigFiles: jsResolutionConfigFilesRead,
  entryPointPatterns: [],
  astFrameworkPatterns: [],
  treeSitterQueries: TYPESCRIPT_QUERIES,
  // Imports use the combined script's coordinates. Published sites use the source file.
  extractRouteFacts: (
    tree,
    file,
    lineOffset,
    locations = requestLocations((row) => row + lineOffset),
  ) => extractFrameworkRouteFacts(tree, file, 0, undefined, locations),
  resolveRouteFacts: typescriptProvider.resolveRouteFacts,
  resolveRouteMounts: typescriptProvider.resolveRouteMounts,
  mroStrategy: typescriptProvider.mroStrategy,
  implementsIsContractOnly: typescriptProvider.implementsIsContractOnly,
  separateStaticAndInstanceMethods: typescriptProvider.separateStaticAndInstanceMethods,
  typeConfig: typescriptConfig,
  exportChecker: tsExportChecker,
  callExtractor: createCallExtractor(typescriptCallConfig),
  fieldExtractor: typescriptFieldExtractor,
  // Script fields use TypeScript literal keys. Leave signature extraction
  // to the scope pass so existing Vue method IDs keep their original form.
  methodExtractor: {
    language: SupportedLanguages.Vue,
    isTypeDeclaration: () => false,
    extract: () => null,
    extractFunctionName: typescriptProvider.methodExtractor?.extractFunctionName,
  },
  definitionPropertiesExtractor({ definitionNode, nodeLabel, filePath }) {
    if (nodeLabel === 'Method')
      return { isStatic: typescriptMethodConfig.isStatic(definitionNode, filePath) };
  },
  variableExtractor: createVariableExtractor(typescriptVariableConfig),
  shouldSkipDefinitionCapture: typescriptProvider.shouldSkipDefinitionCapture,
  isAssignmentOwnerShadowed: typescriptProvider.isAssignmentOwnerShadowed,
  classExtractor: vueClassExtractor,
  resolveContainerTypeOwner: resolveTsJsContainerTypeOwner,
  resolveDetachedOwnerName: typescriptProvider.resolveDetachedOwnerName,
  builtInNames: VUE_BUILT_INS,
  // A `<script>` block runs on the same host as any other module.
  externalReceiverNames: TS_EXTERNAL_RECEIVER_NAMES,
  isExternalModuleSpecifier: isBuiltin,
  // Vue SFC <script> blocks use the TypeScript or TSX grammar,
  // so the TS CFG visitor builds CFGs for the script's functions verbatim —
  // no Vue-specific visitor needed (#2195).
  cfgVisitor: createTypeScriptCfgVisitor(),
  // Scope-resolution pipeline hooks (RFC #909 Ring 3)
  emitScopeCaptures: emitVueScopeCaptures,
  collectCaptureSideChannel: typescriptProvider.collectCaptureSideChannel,
  selectEmbeddedGrammar: (lang) =>
    getTsParser(lang === 'jsx' || lang === 'tsx' ? 'embedded.tsx' : 'embedded.ts').getLanguage(),
  interpretImport: interpretTsImport,
  interpretTypeBinding: interpretTsTypeBinding,
  elementTypeOf: typescriptProvider.elementTypeOf,
  bindingScopeFor: tsBindingScopeFor,
  importOwningScope: tsImportOwningScope,
  receiverBinding: tsReceiverBinding,
  scopeOwnsReceivers: typescriptProvider.scopeOwnsReceivers,
  mergeBindings: (_scope, bindings) => typescriptMergeBindings(bindings),
  arityCompatibility: typescriptArityCompatibility,
  resolveImportTarget: resolveTsImportTarget,
});
