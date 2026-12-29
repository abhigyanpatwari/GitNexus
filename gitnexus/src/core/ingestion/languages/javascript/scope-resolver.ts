/**
 * JavaScript `ScopeResolver` registered in `SCOPE_RESOLVERS` and
 * consumed by the generic `runScopeResolution` orchestrator
 * (RFC #909 Ring 3, issue #928).
 *
 * Follows the same minimal wiring-only pattern as TypeScript (the third
 * migration). Per-hook logic lives in sibling modules:
 *
 *   - `query.ts`          — JS scope query + parser/query singletons
 *   - `captures.ts`       — `emitJsScopeCaptures` (JS grammar, CJS, JSDoc)
 *   - `interpret.ts`      — `interpretJsImport` (delegates to TS interpreter)
 *   - `simple-hooks.ts`   — `jsBindingScopeFor`, `jsImportOwningScope`,
 *                           `jsReceiverBinding` (all delegate to TS hooks)
 *   - `merge-bindings.ts` — `jsMergeBindings` (delegates to TS function)
 *   - `arity.ts`          — `jsArityCompatibility` (delegates to TS function)
 *   - `import-target.ts`  — `makeJsResolveImportTarget` (TS resolver, JS extensions)
 *
 * See `./index.ts` for the full per-module rationale.
 *
 * ## Key differences from TypeScript resolver
 *
 *   - `fieldFallbackOnMethodLookup: true` — JavaScript is dynamically typed;
 *     the field-fallback heuristic is ENABLED (unlike TypeScript, which
 *     disables it because the type-binding layer is precise).
 *   - `allowGlobalFreeCallFallback: true` — CJS `require` patterns and
 *     global helpers (e.g. `process`, `console`) benefit from workspace-
 *     wide unique-name fallback. TypeScript uses explicit imports.
 *   - `hoistTypeBindingsToModule: true` — JSDoc `@returns {T}` bindings are
 *     synthesized on the function scope and hoisted, matching TypeScript's
 *     method return-type hoisting strategy for cross-file chain resolution.
 *
 * JavaScript loads declared tsconfig/jsconfig aliases and workspace-package
 * data through the same configuration readers as TypeScript.
 */

import type { ParsedFile } from 'gitnexus-shared';
import { SupportedLanguages } from 'gitnexus-shared';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import { populateClassOwnedMembers } from '../../scope-resolution/scope/walkers.js';
import type {
  ElementAccessRoute,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import { canonicalizeEcmaWorkspaceBindings } from '../typescript/canonicalize-bindings.js';
import { javascriptProvider, typescriptProvider } from '../typescript.js';
import { javascriptParseContext } from './parse-context.js';
import { jsMergeBindings } from './merge-bindings.js';
import { jsDocArrayElement } from './jsdoc-arrays.js';
import { jsArityCompatibility } from './arity.js';
import { makeJsResolveImportTarget } from './import-target.js';
import { loadTsconfigIndex } from '../typescript/tsconfig.js';
import { createGlobalReceiverLookup } from '../typescript/global-declarations.js';
import { resolveLiteralReceiverMember } from '../typescript/receiver-binding.js';
import {
  bindModuleFormatExports,
  ECMASCRIPT_WILDCARD_REEXPORT_EXCLUDED_NAMES,
  typescriptModuleExports,
} from '../typescript/module-exports.js';
import { isCommonJsExportAssignment } from '../typescript/cjs-export-receiver.js';
import {
  loadNodeWorkspacePackages,
  type WorkspacePackageOptions,
} from '../typescript/workspace-packages.js';
import { isJsSelfBoundCallableFallbackPlausible } from './callable-visibility.js';
import { collectJsFamilyScopeContextPaths } from '../js-family-scope-context.js';
import { selectJsUnionReceiverOwner } from './union-receiver.js';

import { suppressDestructuredReceiver } from '../typescript/destructured-receiver.js';

/**
 * `elementTypeOf` for JavaScript: only an array spelling — JSDoc `{User[]}`,
 * `{Array<User>}` or `{ReadonlyArray<User>}` — yields its element under a
 * subscript. Any other generic (`Map<string, User>`, `Promise<User>`) is not
 * an integer-indexed container and declines, as do the `await` and accessor
 * routes.
 */
function jsArrayElementType(type: string, via: ElementAccessRoute): string | undefined {
  return via.kind === 'index' ? jsDocArrayElement(type) : undefined;
}

async function loadResolutionConfig(repoPath: string, options?: WorkspacePackageOptions) {
  return {
    tsconfigs: await loadTsconfigIndex(repoPath),
    nodeWorkspacePackages: await loadNodeWorkspacePackages(repoPath, options),
  };
}

const javascriptScopeResolver: ScopeResolver = {
  postExtractSourceTextPolicy: 'uncached-files',
  populateWorkspaceReferences(files, context) {
    canonicalizeEcmaWorkspaceBindings(files);
    const config = context.resolutionConfig as
      | Awaited<ReturnType<typeof loadResolutionConfig>>
      | undefined;
    bindModuleFormatExports(files, null, config?.nodeWorkspacePackages ?? null);
  },
  // A JSDoc array spelling types `repos[0].save()`; see jsArrayElementType.
  elementTypeOf: jsArrayElementType,
  // Construction is keyword-prefixed: `new Service(db).doWork()` (#2708).
  constructionSyntax: { keyword: 'new' },
  language: SupportedLanguages.JavaScript,
  languageProvider: javascriptProvider,
  resolveDeclaredReceiverMember: resolveLiteralReceiverMember,
  suppressReceiverLookup: suppressDestructuredReceiver,
  importEdgeReason: 'javascript-scope: import',
  importsBindAtLexicalScope: true,
  ownedMembersBindAtModuleScope: false,

  resolveImportTarget: makeJsResolveImportTarget(),
  moduleExports: typescriptModuleExports,

  /**
   * Expand the scope-resolution file universe with TypeScript files
   * imported from JavaScript files (and transitively from those), so
   * JS → TS imports resolve to IMPORTS/CALLS edges instead of staying
   * unresolved (#4252). Same closure as the TypeScript provider's
   * hook, in the other direction. Mirrors Vue's `.vue` → TS/JS closure.
   */
  collectScopeContextPaths: (options) =>
    collectJsFamilyScopeContextPaths({
      resolveImportTarget: javascriptScopeResolver.resolveImportTarget,
      provider: javascriptProvider,
      siblingProvider: typescriptProvider,
      siblingLanguage: SupportedLanguages.TypeScript,
      ...options,
    }),

  // JavaScript resolution reads the same declared inputs TypeScript does —
  // `jsconfig.json` is a tsconfig by another name, and `package.json` is shared
  // outright. Without them a bare specifier used to fall through to suffix
  // matching (#2953); now it simply does not resolve.
  loadResolutionConfig,
  captureResolutionConfig: (repoPath, scanFiles) => loadResolutionConfig(repoPath, { scanFiles }),
  fileParseContext: javascriptParseContext,
  refreshResolutionConfig: (repoPath, filePaths) =>
    loadResolutionConfig(repoPath, { fresh: true, filePaths }),

  // JavaScript LEGB — same tier ordering as TypeScript; no declaration-
  // merging across type/value/namespace spaces.
  mergeBindings: (existing, incoming) => [...jsMergeBindings([...existing, ...incoming])],

  // Adapter: jsArityCompatibility uses (def, callsite); contract is (callsite, def).
  arityCompatibility: (callsite, def) => jsArityCompatibility(def, callsite),

  selectReceiverTypeOwner: selectJsUnionReceiverOwner,

  buildMro: (graph, parsedFiles, nodeLookup) =>
    buildMro(graph, parsedFiles, nodeLookup, defaultLinearize),

  populateOwners: (parsed: ParsedFile) => populateClassOwnedMembers(parsed),

  // JavaScript `super` keyword: same pattern as TypeScript.
  isSuperReceiver: (text) => /^super(\s*\(|\s*\.|\s*\[|\s*$)/.test(text.trim()),

  isModuleExportAssignment: isCommonJsExportAssignment,

  // JavaScript is dynamically typed — enable the field-fallback heuristic
  // so member-call receivers without type annotations can still resolve
  // through declared class fields (e.g. JSDoc-typed fields).
  fieldFallbackOnMethodLookup: true,

  // Return-type propagation (across ESM imports) mirrors TypeScript's
  // default behavior. JSDoc @returns bindings are hoisted to Module scope
  // and propagated to importers via the standard mechanism.
  propagatesReturnTypesAcrossImports: true,

  // JSDoc @returns bindings are synthesized on the function/method node
  // and hoisted to Module scope by `jsBindingScopeFor` (identical to the
  // TypeScript `tsBindingScopeFor` `@type-binding.return` branch).
  hoistTypeBindingsToModule: true,

  // CJS-heavy codebases often have utility functions exported without
  // explicit imports at the call site. Workspace-wide unique-name fallback
  // recovers these edges.
  allowGlobalFreeCallFallback: true,
  isGlobalNameFallbackPlausible: isJsSelfBoundCallableFallbackPlausible,
  createGlobalReceiverLookup,

  // Same ECMAScript `export *` exclusivity as TypeScript: a name declared by
  // two wildcard sources is refused, not guessed.
  exclusiveWildcardReexports: true,
  // Same ECMAScript rule as TypeScript: named imports bind module-level declarations only.
  namedImportsBindTopLevelOnly: true,
  wildcardReexportExcludedNames: ECMASCRIPT_WILDCARD_REEXPORT_EXCLUDED_NAMES,
};

export { javascriptScopeResolver };
