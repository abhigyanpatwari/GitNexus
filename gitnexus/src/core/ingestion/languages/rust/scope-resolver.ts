import { rustMacroFactsOf } from './import-target.js';
import { registerRustIndexDeclarations } from './index-implementations.js';
import type { GraphNode, ParsedFile, Scope, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import { EdgeConfidence, SupportedLanguages } from 'gitnexus-shared';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import {
  registerRustIndexImports,
  rustElementType,
  rustIndexValidationElementType,
} from './index-operand.js';
import { rustProvider } from '../rust.js';
import {
  rustArityCompatibility,
  rustMergeBindings,
  resolveRustImportTarget,
  rustWildcardCollisionNamespaces,
  rustRestrictionAdmits,
  rustNamedItems,
  rustModuleItemsNamed,
  rustWildcardItems,
  rustWildcardNames,
} from './index.js';
import {
  populateRustOwners,
  populateRustWorkspaceOwners,
  rustTypePathLookup,
} from './method-owners.js';
import { resolveRustMacroArguments, rustMacroReceiverCall } from './macro-references.js';
import { populateRustMacroScopes } from './macro-scope.js';
import {
  prepareRustQualifiedCalls,
  resolveRustQualifiedCallee,
  resolveRustQualifiedFreeCall,
  rustImportWorkspaceOf,
  rustTraitCallRejection,
} from './qualified-call.js';
import { populateRustRangeBindings } from './range-binding.js';
import {
  isClassLike,
  findClassBindingInScope,
  lookupNameClaim,
  resolveAmbiguousInheritanceBaseViaImports,
} from '../../scope-resolution/scope/walkers.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { resolveDefGraphId } from '../../scope-resolution/graph-bridge/ids.js';
import type { GraphNodeLookup } from '../../scope-resolution/graph-bridge/node-lookup.js';
import type { HeritageTypeArgumentSink } from '../../scope-resolution/utils/generic-instantiation.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import { generateId } from '../../../../lib/utils.js';
import { rustIsGlobalNameFallbackPlausible } from './name-fallback-visibility.js';
import { rustImportRestrictionKey } from './module-tree.js';
import { loadRustResolutionConfig, rustCargoTargetRoots } from './cargo-targets.js';

/**
 * Emit Rust `S IMPLEMENTS T` edges from `impl T for S` trait implementations.
 *
 * Rust inheritance is not a base list on the type declaration — it lives on
 * `impl_item { trait: T, type: S }`. The shared `preEmitInheritanceEdges` pass
 * derives an `@reference.inherits` site's edge SOURCE from the enclosing class
 * def, but an `impl_item` scope owns no class-like def, so that pass cannot
 * produce these edges (it only marks the sites handled). The `@reference.inherits`
 * sites synthesized in `captures.ts` carry the trait `T` as `site.name` (target)
 * and the struct `S` as `site.explicitReceiver.name` (source); this hook reads
 * them back and emits the IMPLEMENTS edge with source `S`, target `T`, and the
 * legacy `'trait-impl'` reason — matching the legacy heritage DAG (#1951).
 *
 * Resolution is scope-aware and import-aware, mirroring the shared
 * `preEmitInheritanceEdges` pass: both `S` and `T` resolve from the `impl`
 * block's own scope via `findClassBindingInScope` (scope-chain + single-match
 * fallbacks), then `resolveAmbiguousInheritanceBaseViaImports` for a name that
 * several modules declare (disambiguated by the referencing file's `use`
 * imports). A trait `T` is commonly declared in a different file (e.g. the
 * `rust-traits` fixture imports `Drawable`/`Clickable` from a sibling module);
 * the scope chain reaches it through those `use` bindings. When a name does
 * not resolve to exactly one class-like def — unresolved (e.g. a std trait
 * like `Default`) OR ambiguous across modules (two same-named `struct`s /
 * traits) — NO edge is emitted, restoring the legacy file-scoped path's
 * "a wrong edge is worse than no edge" invariant. (The prior global
 * simple-name index used last-write-wins and could source an `impl` edge from
 * the wrong same-named def across modules.) Idempotent: pre-seeds the dedup
 * set from existing IMPLEMENTS edges so a worker-mode legacy emission (or a
 * re-resolution) is not duplicated.
 */
function emitRustTraitImplEdges(
  graph: KnowledgeGraph,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
  scopes: ScopeResolutionIndexes | undefined,
  recordTypeArguments?: HeritageTypeArgumentSink,
): void {
  if (scopes === undefined) return;

  const emitted = new Set<string>();
  for (const rel of graph.iterRelationshipsByType('IMPLEMENTS')) {
    emitted.add(`${rel.sourceId}->${rel.targetId}`);
  }

  for (const parsed of parsedFiles) {
    for (const site of parsed.referenceSites) {
      if (site.kind !== 'inherits') continue;
      const structName = site.explicitReceiver?.name;
      const traitName = site.name;
      if (structName === undefined || structName === '' || traitName === '') continue;

      // Scope-aware (+ import-aware) resolution from the impl block's scope.
      // Refuse when either end is unresolved or ambiguous.
      const structDef =
        findClassBindingInScope(site.inScope, structName, scopes) ??
        resolveAmbiguousInheritanceBaseViaImports(site.inScope, structName, scopes);
      const traitDef =
        findClassBindingInScope(site.inScope, traitName, scopes) ??
        resolveAmbiguousInheritanceBaseViaImports(site.inScope, traitName, scopes);
      if (structDef === undefined || traitDef === undefined) continue;

      const structGraphId = resolveDefGraphId(structDef.filePath, structDef, nodeLookup);
      const traitGraphId = resolveDefGraphId(traitDef.filePath, traitDef, nodeLookup);
      if (structGraphId === undefined || traitGraphId === undefined) continue;

      // The instantiation the impl was written with — `impl Validator<String>
      // for V` (#2912). Recorded against THIS edge's ids, not the pre-pass's:
      // the pre-pass sources its edge from the enclosing def, and interface
      // dispatch crosses the corrected one emitted here.
      if (site.typeArguments !== undefined) {
        recordTypeArguments?.(structGraphId, traitGraphId, site.typeArguments);
      }

      const edgeKey = `${structGraphId}->${traitGraphId}`;
      if (emitted.has(edgeKey)) continue;
      emitted.add(edgeKey);

      graph.addRelationship({
        id: generateId('IMPLEMENTS', `${edgeKey}:trait-impl`),
        sourceId: structGraphId,
        targetId: traitGraphId,
        type: 'IMPLEMENTS',
        confidence: EdgeConfidence.resolvedInheritance,
        reason: 'trait-impl',
      });
    }
  }
}

function buildRustMro(
  graph: Parameters<ScopeResolver['buildMro']>[0],
  parsedFiles: readonly ParsedFile[],
  nodeLookup: Parameters<ScopeResolver['buildMro']>[2],
): Map<string, string[]> {
  const baseMro = buildMro(graph, parsedFiles, nodeLookup, defaultLinearize);

  const defIdByGraphId = new Map<string, string>();
  for (const parsed of parsedFiles) {
    for (const def of parsed.localDefs) {
      if (!isClassLike(def.type)) continue;
      const graphId = resolveDefGraphId(parsed.filePath, def, nodeLookup);
      if (graphId !== undefined) defIdByGraphId.set(graphId, def.nodeId);
    }
  }

  const fileByDefId = new Map<string, string>();
  for (const parsed of parsedFiles) {
    for (const def of parsed.localDefs) {
      fileByDefId.set(def.nodeId, parsed.filePath);
    }
  }

  for (const rel of graph.iterRelationshipsByType('IMPLEMENTS')) {
    const childDefId = defIdByGraphId.get(rel.sourceId);
    const parentDefId = defIdByGraphId.get(rel.targetId);
    if (childDefId === undefined || parentDefId === undefined) continue;

    const childFile = fileByDefId.get(childDefId);
    const parentFile = fileByDefId.get(parentDefId);
    if (childFile !== parentFile) continue;

    const existing = baseMro.get(childDefId);
    if (existing !== undefined) {
      if (!existing.includes(parentDefId)) existing.push(parentDefId);
    } else {
      baseMro.set(childDefId, [parentDefId]);
    }
  }

  return baseMro;
}

function restoreConstructorTypes(scope: Scope, scopes: ScopeResolutionIndexes): void {
  for (const [name, ref] of scope.typeBindings) {
    if (ref.source !== 'constructor-inferred') continue;
    const separator = ref.rawName.lastIndexOf('::');
    if (separator < 1) continue;
    const owner = ref.rawName.slice(0, separator);
    if (
      findClassBindingInScope(ref.declaredAtScope, owner, scopes, undefined, {
        uniqueQualifiedNameFallback: false,
        purpose: 'type',
        position: ref.lookupPosition ?? ref.bindingRange,
      }) !== undefined
    ) {
      (scope.typeBindings as Map<string, TypeRef>).set(name, {
        ...ref,
        rawName: owner,
        lookupPurpose: 'type',
      });
    }
  }
}

/** A file shared by multiple crates can import a different item in each.
 * Preserve the import edges, but a call needs one definition. Re-exports
 * through distinct files can still agree on that definition. */
const invocationRejection: NonNullable<ScopeResolver['invocationRejection']> = (
  definition,
  site,
  file,
  scopes,
) => {
  const rejected = rustTraitCallRejection(site, scopes);
  if (rejected || definition.filePath === file || site.explicitReceiver) return rejected;
  const config = rustImportWorkspaceOf(scopes)?.resolutionConfig;
  if ((rustCargoTargetRoots(config, file)?.size ?? 0) < 2) return;
  const head = site.rawQualifiedName?.split('::', 1)[0].trim();
  const { imports } = lookupNameClaim(site.inScope, head ?? site.name, scopes, {
    purpose: head === undefined ? 'value' : 'type',
  });
  if (imports.length < 2) return;
  const first = imports[0].targetDefId ?? imports[0].targetFile;
  if (imports.some((edge) => (edge.targetDefId ?? edge.targetFile) !== first)) return 'unknown';
};

// A graph ID can collapse two declarations with the same short name in
// different inline modules. Never attach a method to the one that happened
// to be indexed first unless its declaration matches the resolved receiver.
function matchesTraitReceiver(
  owner: SymbolDefinition,
  source: GraphNode,
  indexes: ScopeResolutionIndexes,
): boolean {
  const at = owner.graphPosition ?? owner.declarationRange;
  const { filePath, startLine, startColumn } = source.properties;
  if (!at || filePath !== owner.filePath || startLine !== at.startLine - 1) return false;
  if (startColumn !== undefined && startColumn !== at.startCol) return false;

  // Inline modules can also share a line. The short name alone cannot
  // disambiguate declarations that map to the same graph ID.
  if (!owner.qualifiedName) return false;
  return !indexes.qualifiedNames.get(owner.qualifiedName).some((id) => {
    if (id === owner.nodeId) return false;
    const other = indexes.defs.get(id);
    return other?.filePath === filePath && other.type === owner.type;
  });
}

export const rustScopeResolver: ScopeResolver = {
  language: SupportedLanguages.Rust,
  languageProvider: rustProvider,
  importEdgeReason: 'rust-scope: use',
  loadResolutionConfig: loadRustResolutionConfig,

  resolveImportTarget: (targetRaw, fromFile, allFilePaths, resolutionConfig, context) =>
    resolveRustImportTarget(targetRaw, fromFile, allFilePaths, resolutionConfig, context),

  // `use m::*` binds m's items and everything m republishes (#821), skipping
  // what the importer cannot see; a name two globs supply as different items
  // of one namespace is ambiguous (E0659) and binds neither. One name carries
  // an item per namespace, so `use m::x` binds m's `mod x` and `fn x` alike.
  filterWildcardNames: rustWildcardNames,
  exclusiveWildcardReexports: true,
  wildcardCollisionNamespaces: rustWildcardCollisionNamespaces,
  importRestrictionAdmits: rustRestrictionAdmits,
  importRestrictionKey: rustImportRestrictionKey,
  namedItems: rustNamedItems,
  moduleItemsNamed: rustModuleItemsNamed,
  // A glob of an inline `mod` binds that module's own items, not its file's.
  wildcardItems: rustWildcardItems,

  mergeBindings: (existing, incoming, scopeId) => rustMergeBindings(existing, incoming, scopeId),

  arityCompatibility: (callsite, def) => rustArityCompatibility(def, callsite),

  // A local `make` cannot shadow `build::Alias::make()`. The path's head
  // still goes through the Rust resolver's lexical and visibility checks.
  qualifiedFreeCallOutranksNameClaim: true,
  resolveQualifiedFreeCall: (site, callerParsed, scopes, workspaceIndex, allFilePaths) =>
    resolveRustQualifiedFreeCall(site, callerParsed, scopes, workspaceIndex, allFilePaths),

  invocationRejection,

  resolveQualifiedCallee: resolveRustQualifiedCallee,

  // A qualified initializer may name either a module factory or an associated
  // function. Restore the constructor's type only after lexical type ownership
  // is known, before imported-return propagation follows the remaining paths.
  // The owner was found as a type, so it is read as one: a fn of its name is
  // another namespace.
  populateNamespaceSiblings: (parsedFiles, scopes, { resolutionConfig }) => {
    const workspace = prepareRustQualifiedCalls(parsedFiles, scopes, resolutionConfig);
    registerRustIndexDeclarations(parsedFiles, scopes, rustTypePathLookup(workspace));
    populateRustMacroScopes(parsedFiles, scopes, resolutionConfig);
    for (const parsed of parsedFiles) {
      registerRustIndexImports(parsed, scopes);
      for (const scope of parsed.scopes) restoreConstructorTypes(scope, scopes);
    }
  },

  buildMro: (graph, parsedFiles, nodeLookup) => buildRustMro(graph, parsedFiles, nodeLookup),

  emitHeritageEdges: (graph, parsedFiles, nodeLookup, scopes, recordTypeArguments) =>
    emitRustTraitImplEdges(graph, parsedFiles, nodeLookup, scopes, recordTypeArguments),

  populateOwners: (parsed: ParsedFile) => populateRustOwners(parsed),
  // The file parser can only predict a local Struct for a nominal trait
  // receiver. Use the resolved definition for enums, aliases and imports.
  emitPostResolutionEdges(graph, files, lookup, indexes) {
    for (const file of files) {
      const receivers = rustMacroFactsOf(file).traitReceivers;
      if (!receivers) continue;
      for (const scope of file.scopes) {
        if (scope.kind !== 'Function' || !scope.parent) continue;
        const parent = indexes.scopeTree.getScope(scope.parent);
        if (parent?.kind !== 'Class') continue;
        const { startLine, startCol } = parent.range;
        const impl = receivers[startLine + ':' + startCol];
        if (!impl || impl.type.includes('<') || impl.type.startsWith('&')) continue;
        for (const method of scope.ownedDefs) {
          if (method.type !== 'Method' || !method.ownerId) continue;
          const owner = indexes.defs.get(method.ownerId);
          if (!owner) continue;
          const sourceId = resolveDefGraphId(owner.filePath, owner, lookup);
          if (sourceId === generateId('Struct', `${file.filePath}:${impl.type}`)) continue;
          const targetId = resolveDefGraphId(file.filePath, method, lookup);
          if (!sourceId || !targetId || !graph.getNode(targetId)) continue;
          const source = graph.getNode(sourceId);
          if (!source || !matchesTraitReceiver(owner, source, indexes)) continue;
          graph.addRelationship({
            id: generateId('HAS_METHOD', `${sourceId}->${targetId}`),
            sourceId,
            targetId,
            type: 'HAS_METHOD',
            confidence: EdgeConfidence.memberOwnership,
            reason: '',
          });
        }
      }
    }
  },

  populateWorkspaceOwners: populateRustWorkspaceOwners,
  resolveDependentReferences: resolveRustMacroArguments,
  receiverCallSite: rustMacroReceiverCall,

  isSuperReceiver: () => false,

  // Subscript route only — Rust has no property-style collection view; `.iter()`
  // / `.values()` are method calls the compound resolver's call branch handles.
  //
  // Fed the annotation AS WRITTEN (`&Vec<User>`, `HashMap<String, User>`), which
  // `normalizeRustTypeName` had already collapsed to `User` by the time the fold
  // saw it. Returning `undefined` is the answer "not a container" and makes the
  // index step decline rather than fold onto the receiver's own class — an
  // `Index`-impl type would otherwise take its own members as the element's.
  elementTypeOf: rustElementType,
  indexValidationElementType: rustIndexValidationElementType,

  populateRangeBindings: populateRustRangeBindings,

  fieldFallbackOnMethodLookup: false,
  hoistTypeBindingsToModule: true,
  propagatesReturnTypesAcrossImports: true,
  allowGlobalFreeCallFallback: true,
  importsBindAtLexicalScope: true,
  isGlobalNameFallbackPlausible: rustIsGlobalNameFallbackPlausible,
};
