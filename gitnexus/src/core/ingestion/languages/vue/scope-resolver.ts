/**
 * Vue `ScopeResolver` registered in `SCOPE_RESOLVERS` and consumed by
 * the generic `runScopeResolution` orchestrator (RFC #909 Ring 3, issue #940).
 *
 * ## Design rationale
 *
 * Vue SFCs compile down to TypeScript/JavaScript — the `<script>` /
 * `<script setup>` block is pure TS/JS, parsed with the TypeScript
 * grammar and captured by `emitVueScopeCaptures` (which delegates
 * to `emitTsScopeCaptures`).  Because of this, nearly all hooks are
 * identical to the TypeScript resolver:
 *
 *   - `mergeBindings` — TypeScript LEGB semantics apply in script blocks.
 *   - `arityCompatibility` — same positional + rest rules.
 *   - `buildMro` / `populateOwners` — shared with TypeScript.
 *   - `isSuperReceiver` — `super(...)` / `super.foo` / `super[x]` pattern.
 *   - `resolveImportTarget` — TypeScript resolver with `.vue` explicit-
 *                             extension support; tsconfig paths loaded via
 *                             `loadResolutionConfig`.
 *
 * ## Key differences from TypeScript
 *
 *   - `language: SupportedLanguages.Vue` — routes the resolver to Vue
 *     files only; TypeScript files use the TypeScript resolver.
 *   - `languageProvider: vueProvider` — the Vue-specific language
 *     provider supplies the right built-ins and export checker for
 *     `<script setup>` (all top-level bindings implicitly exported).
 *   - `importEdgeReason: 'vue-scope: import'` — distinct tag for
 *     debugging / edge provenance.
 *   - `allowGlobalFreeCallFallback: false` — Vue uses explicit imports;
 *     workspace-wide unique-name fallback is unnecessary and would
 *     produce spurious edges for Vue built-ins (ref, reactive, …).
 *
 * ## Options API / this-binding
 *
 * Options API (`defineComponent({ methods: { … } })`) stores methods
 * on the component instance, which tree-sitter sees as object property
 * values.  `this.X()` inside a method resolves via the existing
 * `tsReceiverBinding` hook (inherited from TypeScript), which walks to
 * the enclosing Class scope.  For Options API the enclosing "class" is
 * the `defineComponent({…})` object — not a true class — so `this`
 * calls may not resolve through the type-binding layer.  `fieldFallbackOnMethodLookup`
 * is therefore set to `true` so the field-name fallback catches common
 * patterns even without an explicit type annotation.
 *
 * ## `<script setup>` macro calls
 *
 * `defineProps`, `defineEmits`, `defineExpose`, `withDefaults`, etc.
 * are compiler macros available as globals inside `<script setup>`.
 * They are listed in `vueProvider.builtInNames` and therefore treated
 * as resolved without requiring an import edge.
 */

import type { ParsedFile, ParsedImport } from 'gitnexus-shared';
import { EdgeConfidence, SupportedLanguages, getLanguageFromFilename } from 'gitnexus-shared';
import { generateId } from '../../../../lib/utils.js';
import { emitReturnedCalls } from '../typescript/returned-callables.js';
import { typescriptScopeResolver } from '../typescript/scope-resolver.js';
import { populateClassOwnedMembers } from '../../scope-resolution/scope/walkers.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { canonicalizeEcmaWorkspaceBindings } from '../typescript/canonicalize-bindings.js';
import {
  createGlobalReceiverLookup,
  indexEmbeddedProjectOptions,
} from '../typescript/global-declarations.js';
import { validateTsIndexElement } from '../typescript/index-operand.js';
import { tsDeclaredReceiverType } from '../typescript/range-bindings.js';
import { indexTsCallArguments } from '../typescript/call-arguments.js';
import { indexTsSignatures } from '../typescript/index-signatures.js';
import { suppressAwaitedReceiver, thenableResults } from '../typescript/awaited.js';
import { simpleKey } from '../../scope-resolution/graph-bridge/node-lookup.js';
import { vueProvider } from '../vue.js';
import { loadJsResolutionConfig } from '../typescript/resolution-config-files.js';
import {
  ECMASCRIPT_WILDCARD_REEXPORT_EXCLUDED_NAMES,
  typescriptModuleExports,
} from '../typescript/module-exports.js';
import { typescriptArityCompatibility, typescriptMergeBindings } from '../typescript/index.js';
import { makeTsResolveImportTarget } from '../typescript/import-target.js';
import { extractVueTemplateEdgeData } from '../../vue-sfc-extractor.js';
import { extractParsedFile } from '../../scope-extractor-bridge.js';
import { indexOnlyElementType } from '../../type-extractors/shared.js';

// Languages whose files may be pulled into the Vue scope-resolution pass
// as import-closure context (`.vue` → `.ts` / `.js` cross-file resolution).
const VUE_SCOPE_CONTEXT_LANGUAGES = new Set<SupportedLanguages>([
  SupportedLanguages.Vue,
  SupportedLanguages.TypeScript,
  SupportedLanguages.JavaScript,
]);

function isVueScopeContextLanguage(lang: SupportedLanguages | null): boolean {
  return lang !== null && VUE_SCOPE_CONTEXT_LANGUAGES.has(lang);
}

function loadResolutionConfig(repoPath: string, fresh = false) {
  return loadJsResolutionConfig(repoPath, { fresh });
}

const vueScopeResolver: ScopeResolver = {
  populateWorkspaceReferences: canonicalizeEcmaWorkspaceBindings,
  populateNamespaceSiblings(files, indexes, context) {
    const config = context?.resolutionConfig as Awaited<ReturnType<typeof loadResolutionConfig>>;
    indexEmbeddedProjectOptions(files, indexes, config);
    indexTsCallArguments(files, indexes);
    indexTsSignatures(files, indexes);
  },
  indexValidationElementType: (type, via) => validateTsIndexElement(type, via, 'runtime'),
  resolveReceiverMember: typescriptScopeResolver.resolveReceiverMember,
  resolveDeclaredReceiverMember: typescriptScopeResolver.resolveDeclaredReceiverMember,
  receiverCallSite: typescriptScopeResolver.receiverCallSite,
  callResultAssignmentApplies: typescriptScopeResolver.callResultAssignmentApplies,
  callResultElementType: typescriptScopeResolver.callResultElementType,
  suppressReceiverLookup: suppressAwaitedReceiver,
  selectReceiverTypeOwner: (_, site) => thenableResults.get(site)?.def,
  resolveReceiverChainOwner: (site) => thenableResults.get(site),
  populateRangeBindings: typescriptScopeResolver.populateRangeBindings,
  receiverMemberLookupCoversAllCalls: true,
  // T[] has a built-in number index. A generic name (even Array) can instead
  // declare an index signature whose result is unrelated to its type argument.
  elementTypeOf(type, via) {
    if (via.kind === 'await') return typescriptScopeResolver.elementTypeOf?.(type, via);
    if (type.endsWith('[]')) return indexOnlyElementType(type, via);
  },
  language: SupportedLanguages.Vue,
  languageProvider: vueProvider,
  importEdgeReason: 'vue-scope: import',
  importsBindAtLexicalScope: true,
  ownedMembersBindAtModuleScope: false,

  resolveImportTarget: makeTsResolveImportTarget(),
  moduleExports: typescriptModuleExports,
  resolveDependentReferences: typescriptScopeResolver.resolveDependentReferences,
  resolveUnqualifiedCall: typescriptScopeResolver.resolveUnqualifiedCall,
  postResolutionBindingSites: typescriptScopeResolver.postResolutionBindingSites,
  resolveNamespaceCall: typescriptScopeResolver.resolveNamespaceCall,
  exclusiveWildcardReexports: true,

  // Vue projects universally use TypeScript — load tsconfig so path
  // aliases (`@/`, `~/`, `#/`) resolve through the standard branch.
  loadResolutionConfig,
  captureResolutionConfig: (repoPath, scanFiles) => loadJsResolutionConfig(repoPath, { scanFiles }),
  refreshResolutionConfig: (repoPath, filePaths) =>
    loadJsResolutionConfig(repoPath, { fresh: true, filePaths }),

  // TypeScript LEGB semantics apply inside `<script>` / `<script setup>`.
  mergeBindings: (existing, incoming) => [...typescriptMergeBindings([...existing, ...incoming])],

  // Adapter: typescriptArityCompatibility uses (def, callsite); contract is (callsite, def).
  arityCompatibility: (callsite, def) => typescriptArityCompatibility(def, callsite),

  buildMro: typescriptScopeResolver.buildMro,

  declaredReceiverType: tsDeclaredReceiverType,
  createGlobalReceiverLookup,

  populateOwners: (parsed: ParsedFile) => populateClassOwnedMembers(parsed),

  isSuperReceiver: (text) => /^super(\s*\(|\s*\.|\s*\[|\s*$)/.test(text.trim()),

  // Options API `this.X()` calls may not resolve through the type-binding
  // layer (no formal class declaration), so enable the field-fallback
  // heuristic to catch them via declared field names.
  fieldFallbackOnMethodLookup: true,
  // A `<script lang="ts">` enum member is reached through its enum
  // (`Mode.Off`), never through an untyped value, so the name fallback above
  // must not link `x.Off` to it (#4216).
  excludeEnumMembersFromNameFallback: true,

  // Return-type propagation mirrors TypeScript.
  propagatesReturnTypesAcrossImports: true,
  hoistTypeBindingsToModule: true,

  // Vue uses explicit imports for all external symbols; no global free-
  // call fallback needed (would produce spurious edges for built-ins).
  allowGlobalFreeCallFallback: false,
  // Vue SFC scripts are TypeScript/JavaScript: a named import binds a module-level
  // declaration, never a class member (see the TS resolver).
  namedImportsBindTopLevelOnly: true,
  wildcardReexportExcludedNames: ECMASCRIPT_WILDCARD_REEXPORT_EXCLUDED_NAMES,

  /**
   * Expand the scope-resolution file universe for Vue by performing a
   * transitive closure over imports starting from the primary `.vue` files.
   *
   * Vue SFCs import TypeScript/JavaScript modules (`import { fn } from './api'`),
   * and those modules must be included in the Vue resolution pass for cross-file
   * IMPORTS/CALLS edges to resolve correctly.  Without this expansion, only
   * `.vue` files would be processed and all TS/JS imports would remain
   * unresolved.
   *
   * Keeping this logic here (rather than hard-coding it in `phase.ts`) ensures
   * that shared pipeline code remains language-agnostic.
   */
  collectScopeContextPaths({
    primaryFilePaths,
    preExtractedByPath,
    entryFileContents,
    allScannedPaths,
    resolutionConfig,
  }) {
    const resolveTargets = (parsedImport: ParsedImport, owner: ParsedFile): readonly string[] => {
      if (!parsedImport.targetRaw?.trim()) return [];
      const resolved = vueScopeResolver.resolveImportTarget(
        parsedImport.targetRaw,
        owner.filePath,
        allScannedPaths,
        resolutionConfig,
        { parsedFiles: [owner], parsedImport },
      );
      if (resolved === null) return [];
      if (typeof resolved === 'string') return [resolved];
      return resolved;
    };

    const visited = new Set<string>(primaryFilePaths);
    const queue = [...primaryFilePaths];
    const fallbackParsed = new Map<string, ParsedFile>();

    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;
      let parsed = preExtractedByPath.get(current) ?? fallbackParsed.get(current) ?? undefined;
      if (parsed === undefined) {
        const source = entryFileContents.get(current);
        if (source !== undefined) {
          parsed = extractParsedFile(vueProvider, source, current);
          if (parsed !== undefined) fallbackParsed.set(current, parsed);
        }
      }
      if (parsed === undefined) continue;

      for (const parsedImport of parsed.parsedImports) {
        for (const targetPath of resolveTargets(parsedImport, parsed)) {
          if (!allScannedPaths.has(targetPath)) continue;
          if (!isVueScopeContextLanguage(getLanguageFromFilename(targetPath))) continue;
          if (visited.has(targetPath)) continue;
          visited.add(targetPath);
          queue.push(targetPath);
        }
      }
    }

    return visited;
  },

  /**
   * Emit template-derived edges after standard scope-resolution passes.
   *
   * Six edge categories (all scoped to `.vue` files only):
   *
   *   1. **CALLS** (`vue-template-component`)
   *      PascalCase component elements → the imported component's File node.
   *      Source = the parent file (File node).
   *
   *   2. **CALLS** (`vue-template-callback`) — reserved for future use
   *      (see category 3 below).
   *
   *   3. **CALLS** (`vue-template-callback`)
   *      `@event="handler"` on a **native** HTML element (`<button>`, `<input>`).
   *      Source = the parent file (File node). Target = handler Function/Method.
   *
   *   4. **BINDS_EVENT_HANDLER** (`vue-event: @<eventName>`)
   *      `@event="handler"` on a **component** element.
   *      Source = the handler Function/Method node in the parent file.
   *      Target = the child component's File node.
   *
   *   5. **EMITS_EVENT** (`vue-emit: <eventName>`)
   *      `emit('eventName', …)` / `this.$emit('eventName', …)` in script block.
   *      Source = the file's own File node (self-referential annotation).
   *      Target = the same File node.
   *      These "hanging" edges join with BINDS_EVENT_HANDLER via Cypher query
   *      on the shared component File node to reveal handler/emitter pairs.
   *
   *   6. **ACCESSES** (`vue-template-attribute`)
   *      `:prop="varName"` bound-attribute references.
   *      Source = the file's File node. Target = resolved variable node.
   */
  emitPostResolutionEdges(graph, parsedFiles, nodeLookup, indexes, ctx) {
    // The shared script resolver defers copied wrapper results until publication.
    emitReturnedCalls(graph, parsedFiles, nodeLookup, indexes, ctx);

    // Keep finalize order so the last resolved binding for a local name wins within its file.
    const importTargetsByFile = new Map<string, Map<string, string>>();
    for (const scopeId of indexes.imports.scopes()) {
      const scope = indexes.scopeTree.getScope(scopeId);
      if (!scope?.filePath.endsWith('.vue')) continue;
      const edges = indexes.imports.edgesAt(scopeId);
      if (!edges?.length) continue;

      let targets = importTargetsByFile.get(scope.filePath);
      if (!targets) {
        targets = new Map();
        importTargetsByFile.set(scope.filePath, targets);
      }
      for (const edge of edges) {
        if (edge.targetFile !== null && edge.localName) {
          targets.set(edge.localName, edge.targetFile);
        }
      }
    }

    for (const parsedFile of parsedFiles) {
      if (!parsedFile.filePath.endsWith('.vue')) continue;
      const content = ctx.fileContents.get(parsedFile.filePath);
      if (!content) continue;

      const fileId = generateId('File', parsedFile.filePath);
      const importTargetByName = importTargetsByFile.get(parsedFile.filePath);

      // Extract all template/script edge data in a single pass — avoids
      // re-running TEMPLATE_RE for each individual extractor call.
      const {
        templateComponents,
        nativeEventHandlers,
        componentEventBindings,
        scriptEmitCalls,
        templateAttributeBindings,
      } = extractVueTemplateEdgeData(content, { sourceKind: 'full-sfc' });

      // 1 — Component-reference CALLS
      for (const componentName of templateComponents) {
        const targetFile = importTargetByName?.get(componentName);
        if (!targetFile) continue;
        const targetFileId = generateId('File', targetFile);
        if (!graph.getNode(targetFileId)) continue;
        graph.addRelationship({
          id: generateId('CALLS', `${fileId}:${componentName}->${targetFileId}`),
          sourceId: fileId,
          targetId: targetFileId,
          type: 'CALLS',
          confidence: EdgeConfidence.namedComponentUse,
          reason: 'vue-template-component',
        });
      }

      // 3 — Native-element event-handler CALLS (@click="method" on <button> etc.)
      for (const handlerName of nativeEventHandlers) {
        const handlerNodeId = nodeLookup.get(simpleKey(parsedFile.filePath, handlerName));
        if (!handlerNodeId) continue;
        graph.addRelationship({
          id: generateId('CALLS', `${fileId}:@native:${handlerName}->${handlerNodeId}`),
          sourceId: fileId,
          targetId: handlerNodeId,
          type: 'CALLS',
          confidence: EdgeConfidence.templateEventHandler,
          reason: 'vue-template-callback',
        });
      }

      // 4 — BINDS_EVENT_HANDLER: component event bindings (@event="handler" on component elements)
      for (const { componentName, eventName, handlerName } of componentEventBindings) {
        const targetFile = importTargetByName?.get(componentName);
        if (!targetFile) continue;
        const targetFileId = generateId('File', targetFile);
        if (!graph.getNode(targetFileId)) continue;

        const handlerNodeId = nodeLookup.get(simpleKey(parsedFile.filePath, handlerName));
        if (!handlerNodeId) continue;

        graph.addRelationship({
          id: generateId('BINDS_EVENT_HANDLER', `${handlerNodeId}:@${eventName}->${targetFileId}`),
          sourceId: handlerNodeId,
          targetId: targetFileId,
          type: 'BINDS_EVENT_HANDLER',
          confidence: EdgeConfidence.componentEventBinding,
          reason: `vue-event: @${eventName}`,
        });
      }

      // 5 — EMITS_EVENT: emit() / this.$emit() calls (self-referential annotation)
      for (const { eventName } of scriptEmitCalls) {
        graph.addRelationship({
          id: generateId('EMITS_EVENT', `${fileId}:emit:${eventName}`),
          sourceId: fileId,
          targetId: fileId,
          type: 'EMITS_EVENT',
          confidence: EdgeConfidence.emittedEvent,
          reason: `vue-emit: ${eventName}`,
        });
      }

      // 6 — ACCESSES: bound-attribute references (:prop="varName")
      for (const varName of templateAttributeBindings) {
        const varNodeId = nodeLookup.get(simpleKey(parsedFile.filePath, varName));
        if (!varNodeId) continue;
        graph.addRelationship({
          id: generateId('ACCESSES', `${fileId}:bind:${varName}->${varNodeId}`),
          sourceId: fileId,
          targetId: varNodeId,
          type: 'ACCESSES',
          confidence: EdgeConfidence.templateAttributeBinding,
          reason: 'vue-template-attribute',
        });
      }
    }
  },
};

export { vueScopeResolver };
