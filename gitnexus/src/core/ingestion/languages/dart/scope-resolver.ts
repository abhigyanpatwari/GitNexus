/**
 * Dart `ScopeResolver` registered in `SCOPE_RESOLVERS` and consumed by the
 * generic `runScopeResolution` orchestrator (RFC #909 Ring 3, issue #939).
 *
 * Closest reference: Swift (`swiftScopeResolver`) — both are statically typed,
 * have no `new` keyword, and model `Type(...)` as a reference to the type.
 *
 * ## Dart specifics
 *
 *   - **`implements` / `with`.** Dart can implement (and mixes in) ordinary
 *     classes, so the edge type cannot be decided from the target's symbol
 *     kind (the generic `preEmitInheritanceEdges` pre-pass routes
 *     `Interface`/`Trait` → IMPLEMENTS, everything else → EXTENDS). `extends`
 *     is captured as `@reference.inherits` and rides the generic pre-pass
 *     (target is a class → EXTENDS); `implements`/`with` are carried as
 *     `__heritage__:` side-effect imports and emitted here as IMPLEMENTS by
 *     `emitDartHeritageEdges`. METHOD_IMPLEMENTS then falls out of the shared
 *     MRO/interface-dispatch phase.
 *   - **Mixin MRO.** `buildDartMro` augments the EXTENDS chain with mixin /
 *     interface ancestors (IMPLEMENTS edges) so mixed-in members participate
 *     in method lookup (PHP/Ruby trait pattern).
 *   - **No `new`.** `Type(...)` resolves to the Class node
 *     (`constructorCallTargetsClass`); the cross-file global free-call
 *     fallback is allowed (`allowGlobalFreeCallFallback`).
 *   - **Statically typed** → `fieldFallbackOnMethodLookup: false` (the
 *     field-walk heuristic over-connects when types are reliable).
 */

import { dartNominalType } from './nullable-heritage.js';
import type { ParsedFile, ReferenceSite, Range, SymbolDefinition } from 'gitnexus-shared';
import type { DartCaptureSideChannel } from './language-version.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import { EdgeConfidence, SupportedLanguages } from 'gitnexus-shared';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import {
  populateClassOwnedMembers,
  isClassLike,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { resolveDefGraphId } from '../../scope-resolution/graph-bridge/ids.js';
import type { GraphNodeLookup } from '../../scope-resolution/graph-bridge/node-lookup.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { generateId } from '../../../../lib/utils.js';
import { dartProvider } from '../dart.js';
import { dartArityCompatibility, dartMergeBindings, resolveDartImportTarget } from './index.js';
import { decodeMarker } from '../../utils/heritage-marker.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import type { HeritageTypeArgumentSink } from '../../scope-resolution/utils/generic-instantiation.js';
import {
  dartIsGlobalNameFallbackPlausible,
  recordDartLocalCallables,
} from './name-fallback-visibility.js';
import { captureDartPackageConfig, loadDartPackageConfig } from './package-config.js';
import {
  acceptsDartSubscriptKey,
  dartElementTypeOf,
  dartIndexedTypeName,
  markGuardedDartIndex,
  resolveDartIndexedType,
} from './interpret.js';
import { dartTypeExcludesNull } from './built-ins.js';
import { emitDartPackageDependencies } from './package-dependencies.js';
import {
  dartLibraryModule,
  dartModuleExports,
  populateDartImportNamespaces,
  populateDartLibraryExports,
} from './library-exports.js';
import {
  applyDartPackageLanguageVersions,
  requiresDartPackageSource,
  usesLegacyNullability,
} from './package-language-version.js';

interface ClassDefRef {
  readonly graphId: string;
  readonly filePath: string;
}

/**
 * Resolve a class simple name to a graph id with FILE AFFINITY: prefer a
 * definition in `preferredFile`, then a workspace-unique match, otherwise
 * refuse to guess (return undefined). This avoids the cross-file simple-name
 * collision a global last-write-wins map produces — two files each declaring
 * `Logger` where one `implements Logger` must bind its OWN file's `Logger`.
 */
function pickClassByName(
  name: string,
  preferredFile: string,
  defsByName: ReadonlyMap<string, readonly ClassDefRef[]>,
): string | undefined {
  const cands = defsByName.get(name);
  if (cands === undefined || cands.length === 0) return undefined;
  const sameFile = cands.find((c) => c.filePath === preferredFile);
  if (sameFile !== undefined) return sameFile.graphId;
  if (cands.length === 1) return cands[0]!.graphId;
  return undefined; // ambiguous across files, none same-file — don't emit a wrong edge
}

/**
 * Emit IMPLEMENTS edges for Dart `implements`/`with` clauses, carried from
 * `captures.ts` as `__heritage__:<kind>:<base>:<child>` side-effect imports.
 * The marker lives in the implementing class's `ParsedFile`, so both the child
 * and base names are resolved with same-file affinity (see `pickClassByName`),
 * which keeps cross-file same-name classes from collapsing (mirror of Ruby's
 * `emitRubyMixinEdges`, with the #1951-style file-affinity hardening).
 */
function emitDartHeritageEdges(
  graph: KnowledgeGraph,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
  recordTypeArguments?: HeritageTypeArgumentSink,
): void {
  const defsByName = new Map<string, ClassDefRef[]>();
  for (const parsed of parsedFiles) {
    for (const def of parsed.localDefs) {
      if (!isClassLike(def.type)) continue;
      const graphId = resolveDefGraphId(parsed.filePath, def, nodeLookup);
      if (graphId === undefined) continue;
      const simpleName = def.qualifiedName?.split('.').pop() ?? def.qualifiedName ?? '';
      if (simpleName === '') continue;
      let list = defsByName.get(simpleName);
      if (list === undefined) {
        list = [];
        defsByName.set(simpleName, list);
      }
      list.push({ graphId, filePath: parsed.filePath });
    }
  }

  // Pre-seed with existing IMPLEMENTS edges (reason-qualified) so a class that
  // both `implements X` and `with X` keeps both distinct edges.
  const emitted = new Set<string>();
  for (const rel of graph.iterRelationshipsByType('IMPLEMENTS')) {
    emitted.add(`${rel.sourceId}->${rel.targetId}:${rel.reason}`);
  }

  for (const parsed of parsedFiles) {
    for (const imp of parsed.parsedImports) {
      const raw = imp.targetRaw;
      if (typeof raw !== 'string') continue;
      const decoded = decodeMarker(raw);
      if (decoded?.kind !== 'heritage') continue;
      const parts = decoded.fields;
      if (parts.length < 3) continue;
      const [kind, baseName, childName, rawTypeArguments] = parts;
      const childId = pickClassByName(childName!, parsed.filePath, defsByName);
      const baseId = pickClassByName(baseName!, parsed.filePath, defsByName);
      if (childId === undefined || baseId === undefined || childId === baseId) continue;
      // The instantiation this clause was written with — `implements
      // Validator<String>` (#2912). Recorded before the dedup below, since the
      // FIRST writer wins on both sides and an edge deduped here still needs
      // its arguments. A marker from a pre-#2912 cache has no fourth field,
      // which reads as unknown.
      if (rawTypeArguments !== undefined) {
        const typeArguments = typeApplicationArguments(rawTypeArguments);
        if (typeArguments !== undefined) recordTypeArguments?.(childId, baseId, typeArguments);
      }
      const key = `${childId}->${baseId}:${kind}`;
      if (emitted.has(key)) continue;
      emitted.add(key);
      graph.addRelationship({
        id: generateId('IMPLEMENTS', key),
        sourceId: childId,
        targetId: baseId,
        type: 'IMPLEMENTS',
        confidence: EdgeConfidence.declaredHeritage,
        reason: kind!,
      });
    }
  }
}

/**
 * Dart MRO: the EXTENDS superclass chain (`defaultLinearize`) augmented with
 * mixin / interface ancestors discovered via IMPLEMENTS edges, so mixed-in and
 * interface-default members participate in method lookup. Mixins are appended
 * after the superclass chain (first-seen approximates Dart linearization for
 * dispatch purposes).
 */
function buildDartMro(
  graph: KnowledgeGraph,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
): Map<string, string[]> {
  const mro = buildMro(graph, parsedFiles, nodeLookup, defaultLinearize);

  const defIdByGraphId = new Map<string, string>();
  for (const parsed of parsedFiles) {
    for (const def of parsed.localDefs) {
      if (!isClassLike(def.type)) continue;
      const graphId = resolveDefGraphId(parsed.filePath, def, nodeLookup);
      if (graphId !== undefined) defIdByGraphId.set(graphId, def.nodeId);
    }
  }

  const implsByChild = new Map<string, Set<string>>();
  for (const rel of graph.iterRelationshipsByType('IMPLEMENTS')) {
    const child = defIdByGraphId.get(rel.sourceId);
    const base = defIdByGraphId.get(rel.targetId);
    if (child === undefined || base === undefined) continue;
    let set = implsByChild.get(child);
    if (set === undefined) {
      set = new Set();
      implsByChild.set(child, set);
    }
    set.add(base);
  }

  for (const [childDefId, impls] of implsByChild) {
    const extendsChain = mro.get(childDefId) ?? [];
    const seen = new Set(extendsChain);
    const merged = [...extendsChain];
    for (const base of impls) {
      if (!seen.has(base)) {
        seen.add(base);
        merged.push(base);
      }
    }
    mro.set(childDefId, merged);
  }

  return mro;
}

const indexedCalls = new WeakMap<ReferenceSite, { name: string; range: Range }>();
// Recompute per resolution. An unchanged file can switch language version
// when only the package's SDK lower bound changes.
const legacyLibraries = new WeakMap<ScopeResolutionIndexes['moduleScopes'], ReadonlySet<string>>();

function bindIndexedCalls(files: readonly ParsedFile[]) {
  for (const file of files) {
    const data = file.captureSideChannel as DartCaptureSideChannel | undefined;
    if (!data?.indexedCalls && !data?.guardedIndexes) continue;
    for (const site of file.referenceSites) {
      if (site.kind !== 'call' || !site.receiverChain) continue;
      // Captures store the consumer identifier. The fold still uses the whole call position.
      const key = sourceRangeKey(site.nameRange ?? site.atRange);
      const guards = data.guardedIndexes?.[key];
      if (guards) markGuardedDartIndex(site.atRange, guards);
      const producer = data.indexedCalls?.[key];
      if (producer) indexedCalls.set(site, producer);
    }
  }
}

// Dart gives integer literals a double context. Other primitive mismatches
// are conclusive only for SDK types in the method's declaring library.
function incompatibleLiteral(actual: string, formal: string): boolean {
  if (actual === 'Null') return dartTypeExcludesNull(formal);
  if (actual === formal) return false;
  switch (formal) {
    case 'num':
      return actual !== 'int' && actual !== 'double';
    case 'double':
      return actual !== 'int';
    case 'int':
    case 'bool':
    case 'String':
      return true;
    default:
      return false;
  }
}

// Named arguments select their declared slot without consuming a positional
// slot. Omitted named parameters can leave gaps in declaration order.
function indexedFormalTypes(def: SymbolDefinition, site: ReferenceSite) {
  const formals = def.declaredParameterTypes ?? def.parameterTypes;
  if (!formals?.length || formals.length !== def.parameterCount) return;
  const labels = site.namedArguments;
  if (!labels?.length) return formals;
  const positions = site.namedArgumentPositions;
  const names = def.parameterNames;
  if (positions?.length !== labels.length || names?.length !== formals.length) return;
  const byName = new Map(names.map((name, i) => [name, formals[i]]));
  let named = 0;
  return site.argumentTypes?.map((_, i) => {
    if (positions[named] === i) return byName.get(labels[named++]);
    return formals[i - named];
  });
}

const rejectIndexedArguments: NonNullable<ScopeResolver['invocationRejection']> = (
  def,
  site,
  callerFilePath,
  scopes,
) => {
  if (!site.argumentTypes || !site.receiverChain) return;
  if (decodeReceiverChain(site.receiverChain)?.steps.at(-1)?.kind !== 'index') return;
  const formals = indexedFormalTypes(def, site);
  if (!formals) return;
  const module = scopes.moduleScopes.get(def.filePath);
  if (!module) return;
  const owner = def.ownerId ? scopes.defs.byId.get(def.ownerId) : undefined;
  // A legacy caller sees imported parameter types as nullable. The same
  // applies to a null-safe caller importing a legacy declaration.
  const legacy = legacyLibraries.get(scopes.moduleScopes);
  const legacyCall = legacy?.has(callerFilePath) || legacy?.has(def.filePath);
  const rejected = site.argumentTypes.some((actual, i) => {
    const formal = formals[i];
    if (!actual || !formal) return false;
    if (actual === 'Null' && (legacyCall || formal.endsWith('?'))) return false;
    const expected = formal.replace(/\?$/, '');
    if (def.typeParameters?.some((p) => p.name === expected)) return false;
    if (owner?.typeParameters?.some((p) => p.name === expected)) return false;
    const target = resolveDartIndexedType(
      expected,
      module,
      scopes,
      def.nameRange,
      actual === 'Null' ? 'null' : 'literal',
    );
    if (typeof target === 'string') return incompatibleLiteral(actual, target);
    return actual === 'Null' && !!target && isClassLike(target.type);
  });
  return rejected ? 'inapplicable' : undefined;
};

export const dartScopeResolver: ScopeResolver = {
  specializeNullableHeritageFormal: (_owner, _formal, actual) => {
    const nominal = dartNominalType(actual);
    return nominal === null || nominal.endsWith('?') ? nominal : nominal + '?';
  },
  normalizeNullableHeritageSignature: (type) => dartNominalType(type) ?? type,
  populateWorkspaceReferences: (files, ctx) => {
    applyDartPackageLanguageVersions(files, ctx);
    bindIndexedCalls(files);
    populateDartLibraryExports(files, ctx);
    // Last: it reads the final scopes, and its spread keeps the library facts.
    recordDartLocalCallables(files);
  },
  moduleExports: dartModuleExports,
  namespaceExportsFromModuleExports: true,
  followsInstanceCallResultTypes: true,
  reportedUnboundReceiverNames: new Set(['_']),
  language: SupportedLanguages.Dart,
  languageProvider: dartProvider,
  importEdgeReason: 'dart-scope: import',

  loadResolutionConfig: loadDartPackageConfig,
  captureResolutionConfig: captureDartPackageConfig,
  // Package dependencies use cached ParsedFile facts, never raw source text.
  postExtractSourceTextPolicy: 'uncached-files',
  requiresPostExtractSourceText: requiresDartPackageSource,
  emitPostResolutionEdges: (graph, parsedFiles, _nodeLookup, _indexes, ctx) =>
    emitDartPackageDependencies(graph, parsedFiles, ctx.resolutionConfig),
  resolveImportTarget: (targetRaw, fromFile, allFilePaths, resolutionConfig) =>
    resolveDartImportTarget(targetRaw, fromFile, allFilePaths, resolutionConfig),

  isNamespaceImport: (parsedImport) => parsedImport.kind === 'namespace',

  // Dart `import` is whole-library: every name of the target's public export
  // closure enters scope, less what the directive's `show` / `hide` removes.
  // Those names are NOT expanded per importer (no `expandsWildcardTo`): each
  // library's namespace is published once in the shared per-namespace binding
  // channel and every importing file lists the namespaces it sees, so the
  // wildcard import stays one edge per directive. An imported callable's
  // return type is read from the declaration the binding names.
  populateImportNamespaces: populateDartImportNamespaces,
  populateNamespaceSiblings(files, indexes, ctx) {
    const legacy = new Set<string>();
    for (const file of files) {
      if (usesLegacyNullability(file, ctx.resolutionConfig)) legacy.add(file.filePath);
    }
    if (legacy.size) legacyLibraries.set(indexes.moduleScopes, legacy);
  },

  // Dart shadowing: local declarations hide imports.
  mergeBindings: (existing, incoming) => [...dartMergeBindings([...existing, ...incoming])],
  mergeBindingsAreAssociative: true,

  // Adapter: dartArityCompatibility uses (def, callsite); contract is (callsite, def).
  arityCompatibility: (callsite, def) => dartArityCompatibility(def, callsite),
  invocationRejection: rejectIndexedArguments,

  buildMro: (graph, parsedFiles, nodeLookup) => buildDartMro(graph, parsedFiles, nodeLookup),

  // Methods/fields are owned by their enclosing class/mixin/extension.
  populateOwners: (parsed: ParsedFile) => populateClassOwnedMembers(parsed),

  // `super.method()` dispatches through the superclass + mixin chain.
  isSuperReceiver: (text) => text.trim() === 'super',

  // `implements` / `with` IMPLEMENTS edges (extends rides the generic
  // inherits pre-pass; these need an explicit, kind-independent edge type).
  emitHeritageEdges: (graph, parsedFiles, nodeLookup, _scopes, recordTypeArguments) =>
    emitDartHeritageEdges(graph, parsedFiles, nodeLookup, recordTypeArguments),

  // Share await and List indexing rules with the parse-side chain walk.
  elementTypeOf: dartElementTypeOf,
  indexedTypeName: dartIndexedTypeName,
  subscriptMemberName: '[]',
  resolveReceiverMember: (owner, name, site, scopes, model) => {
    if (site.callForm !== 'index') return;
    // Resolve the formal in the operator's library, the operand at the call.
    for (const id of [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)]) {
      const methods = model.methods.lookupAllByOwner(id, name);
      if (!methods.length) continue;
      if (methods.length !== 1) return;
      const [definition] = methods;
      const key = (definition.declaredParameterTypes ?? definition.parameterTypes)?.[0];
      const module = dartLibraryModule(definition.filePath, scopes);
      const result = definition.returnType;
      if (!key || !module || !result) return;
      const parameters = scopes.defs.byId.get(id)?.typeParameters;
      if (parameters?.some((p) => key.split(/[<>,?]/).includes(p.name))) return;
      const formal = { spelling: key, scope: module, position: definition.nameRange };
      const nullable = result.endsWith('?');
      if (!acceptsDartSubscriptKey(formal, site, scopes, nullable)) return;
      return {
        kind: 'resolved',
        definition,
        resultType: { spelling: nullable ? result.slice(0, -1) : result, scope: module },
      };
    }
  },
  receiverCallSite: (site) => indexedCalls.get(site),
  suppressReceiverLookup: (type, { site, scopes }) => {
    if (type.source !== 'return-annotation' || !site.receiverChain) return false;
    if (decodeReceiverChain(site.receiverChain)?.steps[0]?.kind !== 'index') return false;
    // An indexed function value is not its result. A method hoisted from an
    // unrelated class is not a free function, either.
    const call = indexedCalls.get(site);
    if (!call) return true;
    const claim = lookupNameClaim(site.inScope, call.name, scopes, {
      position: site.atRange,
      purpose: 'value',
      callee: true,
    });
    return (
      claim.scope?.kind === 'Module' && claim.bindings.some(({ def }) => def.type === 'Method')
    );
  },

  // Dart is statically typed — the field-fallback heuristic over-connects.
  fieldFallbackOnMethodLookup: false,
  propagatesReturnTypesAcrossImports: true,

  // `dartBindingScopeFor` hoists every method's return-type binding out of
  // its class body onto the Module scope (as C# does), so the text cascade
  // must walk up there to type `svc.getUser().save()`. Those bindings are
  // keyed by bare name, so the walk only accepts one a member of the
  // receiver's own class declared: a same-named method of another class in
  // the file, or an imported top-level function, must not answer.
  hoistTypeBindingsToModule: true,
  hoistedTypeBindingsRequireOwner: true,

  // No `new`: bare `Foo()` resolves to the type; with cross-file imports the
  // callee is reachable workspace-wide.
  allowGlobalFreeCallFallback: true,
  isGlobalNameFallbackPlausible: dartIsGlobalNameFallbackPlausible,
  constructorCallTargetsClass: true,
};
