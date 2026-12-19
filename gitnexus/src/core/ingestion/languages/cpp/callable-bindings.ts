/** Ordinary unqualified callable lookup and ADL barriers owned by C++. */
import type { BindingRef, NameLookupOptions, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { lookupBindingsAt, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { definitionIdPosition } from '../../scope-resolution/utils/definition-id.js';

/** A literal include exposes every overload declared in the header's module scope. */
export function populateCppIncludedOverloads(indexes: ScopeResolutionIndexes): void {
  const augmentations = indexes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
  for (const [scopeId, names] of indexes.bindings) {
    for (const [name, bindings] of names) {
      const additions: BindingRef[] = [];
      const seen = new Set(bindings.map((binding) => binding.def.nodeId));
      for (const binding of bindings) {
        const edge = binding.via;
        if (
          edge?.kind !== 'wildcard-expanded' ||
          edge.targetModuleScope === undefined ||
          binding.def.type !== 'Function'
        )
          continue;
        const target = indexes.scopeTree.getScope(edge.targetModuleScope);
        for (const candidate of target?.bindings.get(edge.targetExportedName ?? name) ?? []) {
          const def = candidate.def;
          if (
            def.type !== 'Function' ||
            def.ownerId !== undefined ||
            def.qualifiedName !== binding.def.qualifiedName ||
            seen.has(def.nodeId)
          )
            continue;
          seen.add(def.nodeId);
          additions.push({
            ...binding,
            def,
            via: { ...edge, targetDefId: def.nodeId },
            ...(edge.atRange === undefined
              ? {}
              : {
                  declarationRange: edge.atRange,
                  availableFrom: {
                    startLine: edge.atRange.endLine,
                    startCol: edge.atRange.endCol,
                  },
                }),
          });
        }
      }
      if (additions.length === 0) continue;
      let augmented = augmentations.get(scopeId);
      if (augmented === undefined) {
        augmented = new Map();
        augmentations.set(scopeId, augmented);
      }
      augmented.set(name, [...(augmented.get(name) ?? []), ...additions]);
    }
  }
}

/**
 * ISO C++ `[basic.lookup.unqual]` §7: ADL is suppressed when ordinary
 * unqualified lookup finds:
 *   - a name that is NOT a function or function template, OR
 *   - a block-scope function declaration that is NOT a using-declaration.
 *
 * Combined walker that stops at the **nearest scope** where `name` has any
 * binding (callable or non-callable) and returns:
 *   - `callables`: Function/Method/Constructor defs found at that scope
 *   - `nonCallableFound`: a non-function binding was present (variable, class, etc.)
 *   - `blockScopeDeclFound`: a callable was found at a Function or Block scope
 *     (block-scope function declaration that blocks ADL)
 *
 * One pass, one stop — no divergence between callable collection and blocker
 * detection.
 */
export function findCallableBindingsAndAdlBlocker(
  startScope: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
  options?: NameLookupOptions,
): {
  callables: readonly SymbolDefinition[];
  nonCallableFound: boolean;
  blockScopeDeclFound: boolean;
} {
  // Use the same ownership and provenance selection as every other consumer.
  // Deduplicating finalized and augmented refs before selection can discard the
  // using-declaration range that proves a callable belongs to this scope.
  const claim = lookupNameClaim(startScope, name, scopes, {
    purpose: 'value',
    ...options,
    expandLocalBindings: (scope, local, indexed) =>
      (scope.kind === 'Module' || scope.kind === 'Namespace') &&
      local.every((binding) => binding.def.type === 'Function')
        ? indexed.filter(
            (binding) =>
              binding.def.type === 'Function' && binding.via?.kind === 'wildcard-expanded',
          )
        : [],
  });
  const allowMethodBindings = claim.scope?.kind !== 'Module' && claim.scope?.kind !== 'Namespace';
  const isCallable = (binding: BindingRef): boolean =>
    binding.def.type === 'Function' ||
    (allowMethodBindings && binding.def.type === 'Method') ||
    binding.def.type === 'Constructor';
  const callables = new Map<string, SymbolDefinition>();
  for (const binding of normalizeIncludedCallableDeclarations(claim.bindings, scopes)) {
    if (isCallable(binding)) callables.set(binding.def.nodeId, binding.def);
  }
  // C++ constructor-form calls share the class spelling. Local class lookup
  // takes precedence over include refs, but its own constructor compatibility
  // refs still belong to that selected entity. Defaulted C++ constructors can
  // retain the parser's Function label; exact class ownership is authoritative.
  const classOwners = new Set(
    claim.bindings
      .filter(
        (binding) =>
          binding.def.type === 'Class' ||
          binding.def.type === 'Struct' ||
          binding.def.type === 'Record',
      )
      .map((binding) => binding.def.nodeId),
  );
  if (claim.status === 'resolved' && claim.scope !== undefined && classOwners.size > 0) {
    for (const { def } of lookupBindingsAt(claim.scope.id, name, scopes)) {
      if (
        (def.type === 'Constructor' || def.type === 'Method' || def.type === 'Function') &&
        def.ownerId !== undefined &&
        classOwners.has(def.ownerId)
      )
        callables.set(def.nodeId, def);
    }
  }
  return {
    callables: collapseCppRedeclarations([...callables.values()], scopes),
    nonCallableFound:
      claim.status === 'blocked' || claim.bindings.some((binding) => !isCallable(binding)),
    // Imported functions introduced by using declarations do not suppress ADL.
    blockScopeDeclFound:
      (claim.scope?.kind === 'Function' || claim.scope?.kind === 'Block') &&
      claim.bindings.some((binding) => binding.origin === 'local' && isCallable(binding)),
  };
}

const callableDefinitionScopes = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  {
    readonly files: ReadonlySet<string>;
    readonly anchors: ReadonlySet<string>;
  }
>();

/** Coalesce a literal-include prototype with its unique local definition. */
function normalizeIncludedCallableDeclarations(
  bindings: readonly BindingRef[],
  scopes: ScopeResolutionIndexes,
): readonly BindingRef[] {
  if (!bindings.some((binding) => binding.via?.kind === 'wildcard-expanded')) return bindings;
  const definitionIndex = callableDefinitionIndex(scopes);
  const hasBody = (def: SymbolDefinition): boolean => callableHasBody(def, scopes);
  const localBySignature = new Map<string, Set<string>>();
  for (const binding of bindings) {
    if (binding.origin !== 'local' || !hasBody(binding.def)) continue;
    const signature = callableRedeclarationSignature(binding.def);
    if (signature === undefined) continue;
    const ids = localBySignature.get(signature) ?? new Set<string>();
    ids.add(binding.def.nodeId);
    localBySignature.set(signature, ids);
  }
  return bindings.filter((binding) => {
    if (
      binding.via?.kind !== 'wildcard-expanded' ||
      !definitionIndex.files.has(binding.def.filePath) ||
      hasBody(binding.def)
    )
      return true;
    const signature = callableRedeclarationSignature(binding.def);
    return signature === undefined || localBySignature.get(signature)?.size !== 1;
  });
}

function callableRedeclarationSignature(def: SymbolDefinition): string | undefined {
  if (
    def.type !== 'Function' ||
    def.ownerId !== undefined ||
    def.qualifiedName === undefined ||
    def.parameterCount === undefined ||
    def.parameterTypes === undefined ||
    def.parameterTypes.length !== def.parameterCount ||
    def.parameterTypes.some((type) => type === '') ||
    (def.typeParameters?.length ?? 0) > 0 ||
    def.templateConstraints !== undefined
  )
    return undefined;
  return JSON.stringify([
    def.namespacePrefix ?? '',
    def.qualifiedName,
    def.parameterCount,
    def.parameterTypes,
    def.parameterTypeClasses,
  ]);
}

function callableDefinitionIndex(scopes: ScopeResolutionIndexes) {
  let definitions = callableDefinitionScopes.get(scopes.scopeTree);
  if (definitions === undefined) {
    const files = new Set<string>();
    const anchors = new Set<string>();
    for (const scope of scopes.scopeTree.byId.values()) {
      files.add(scope.filePath);
      if (scope.kind === 'Function') {
        anchors.add(`${scope.filePath}\0${scope.range.startLine}\0${scope.range.startCol}`);
      }
    }
    definitions = { files, anchors };
    callableDefinitionScopes.set(scopes.scopeTree, definitions);
  }
  return definitions;
}

function callableHasBody(def: SymbolDefinition, scopes: ScopeResolutionIndexes): boolean {
  const position = definitionIdPosition(def.nodeId, def.filePath);
  return (
    position !== undefined &&
    callableDefinitionIndex(scopes).anchors.has(
      `${def.filePath}\0${position.line}\0${position.column}`,
    )
  );
}

/** Same function identity: top-level cv is already absent from the signature. */
function cppFunctionIdentity(def: SymbolDefinition): string | undefined {
  if (
    def.type !== 'Function' ||
    def.ownerId !== undefined ||
    def.qualifiedName === undefined ||
    def.parameterCount === undefined ||
    def.parameterTypes === undefined ||
    def.parameterTypes.length !== def.parameterCount ||
    def.parameterTypes.some((type) => type === '')
  )
    return undefined;
  return JSON.stringify([
    def.namespacePrefix ?? '',
    def.qualifiedName,
    def.parameterCount,
    def.parameterTypes,
    def.parameterTypeClasses ?? null,
    def.typeParameters ?? null,
    def.templateConstraints ?? null,
  ]);
}

/** Defaults belong to the first declaration; the definition often omits them. */
function withMergedDefaultArguments(
  chosen: SymbolDefinition,
  group: readonly SymbolDefinition[],
): SymbolDefinition {
  let required = chosen.requiredParameterCount;
  for (const def of group) {
    if (def.requiredParameterCount === undefined) continue;
    required =
      required === undefined
        ? def.requiredParameterCount
        : Math.min(required, def.requiredParameterCount);
  }
  return required === undefined || required === chosen.requiredParameterCount
    ? chosen
    : { ...chosen, requiredParameterCount: required };
}

/** A prototype and its definition are one function, including top-level const. */
export function collapseCppRedeclarations(
  defs: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
): SymbolDefinition[] {
  const groups = new Map<string, SymbolDefinition[]>();
  const collapsed: SymbolDefinition[] = [];
  for (const def of defs) {
    const key = cppFunctionIdentity(def);
    if (key === undefined) {
      collapsed.push(def);
      continue;
    }
    const group = groups.get(key);
    if (group) group.push(def);
    else groups.set(key, [def]);
  }
  for (const group of groups.values()) {
    if (group.length === 1) {
      collapsed.push(group[0]!);
      continue;
    }
    const bodies = group.filter((def) => callableHasBody(def, scopes));
    collapsed.push(withMergedDefaultArguments(bodies.length === 1 ? bodies[0]! : group[0]!, group));
  }
  return collapsed;
}
