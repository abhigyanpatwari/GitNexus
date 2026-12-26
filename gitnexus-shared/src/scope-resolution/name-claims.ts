/** Pure lexical ownership shared by registries, inference, and import provenance. */
import type {
  BindingRef,
  ImportEdge,
  NameClaim,
  NameLookupOptions,
  Range,
  Scope,
  ScopeId,
  ScopeLookup,
  SourcePosition,
  TypeRef,
} from './types.js';
import { importEdgeNamesFiles } from './import-visibility.js';
import { typeBindingTakeoverAt } from './type-binding-takeovers.js';

export interface ScopeClaimSelection {
  readonly status: 'absent' | 'blocked' | 'selected' | 'module';
  readonly claims: readonly NameClaim[];
}
export interface NameClaimResult {
  readonly status: 'absent' | 'blocked' | 'resolved';
  readonly scope?: Scope;
  readonly typeBinding?: TypeRef;
  /** The selected value comes from the active position-ranged write. */
  readonly fromTakeover?: true;
  readonly bindings: readonly BindingRef[];
  readonly imports: readonly ImportEdge[];
  readonly claims: readonly NameClaim[];
}
export interface NameClaimSources {
  readonly scopes: ScopeLookup;
  readonly bindingsAt?: (scope: Scope, name: string) => readonly BindingRef[];
  readonly importsAt?: (scope: Scope) => readonly ImportEdge[];
}
/** Multiple import paths can name one declaration. Preserve ambiguity across IDs. */
export function soleBindingDefinition(
  bindings: readonly BindingRef[],
): BindingRef['def'] | undefined {
  const first = bindings[0]?.def;
  if (!first) return;
  for (let i = 1; i < bindings.length; i++) {
    if (bindings[i].def.nodeId !== first.nodeId) return;
  }
  return first;
}

const NO_BINDINGS: readonly BindingRef[] = Object.freeze([]);
const NO_CLAIMS: readonly NameClaim[] = Object.freeze([]);
const NO_IMPORTS: readonly ImportEdge[] = Object.freeze([]);
const NO_SELECTION: ScopeClaimSelection = Object.freeze({ status: 'absent', claims: NO_CLAIMS });
const ABSENT: NameClaimResult = Object.freeze({
  status: 'absent',
  bindings: NO_BINDINGS,
  imports: NO_IMPORTS,
  claims: NO_CLAIMS,
});
// Published scope arrays are readonly. Cache by the array, not the scope ID:
// finalization and cache hydration can replace a scope's import/claim snapshot.
const claimsByName = new WeakMap<readonly NameClaim[], ReadonlyMap<string, readonly NameClaim[]>>();
const importsByName = new WeakMap<
  readonly ImportEdge[],
  ReadonlyMap<string, readonly ImportEdge[]>
>();

export function nameClaimsFor(scope: Scope, name: string): readonly NameClaim[] {
  const claims = scope.nameClaims;
  if (claims === undefined || claims.length === 0) return NO_CLAIMS;
  let byName = claimsByName.get(claims);
  if (byName === undefined) {
    const indexed = new Map<string, NameClaim[]>();
    for (const claim of claims) {
      const bucket = indexed.get(claim.name);
      if (bucket === undefined) indexed.set(claim.name, [claim]);
      else bucket.push(claim);
    }
    byName = indexed;
    claimsByName.set(claims, byName);
  }
  return byName.get(name) ?? NO_CLAIMS;
}

export function importsFor(imports: readonly ImportEdge[], name: string): readonly ImportEdge[] {
  if (imports.length === 0) return NO_IMPORTS;
  let byName = importsByName.get(imports);
  if (byName === undefined) {
    const indexed = new Map<string, ImportEdge[]>();
    for (const edge of imports) {
      if (edge.kind === 'side-effect' || edge.kind === 'dynamic-resolved') continue;
      const bucket = indexed.get(edge.localName);
      if (bucket === undefined) indexed.set(edge.localName, [edge]);
      else bucket.push(edge);
    }
    byName = indexed;
    importsByName.set(imports, byName);
  }
  return byName.get(name) ?? NO_IMPORTS;
}
const compare = (a: SourcePosition, b: SourcePosition): number =>
  a.startLine - b.startLine || a.startCol - b.startCol;

/** What a frozen binding array holds, scanned once: a frozen array never changes. */
interface FrozenBindingFacts {
  readonly anyAvailableFrom: boolean;
  readonly anyImportRestriction: boolean;
}
const frozenBindingFacts = new WeakMap<readonly BindingRef[], FrozenBindingFacts>();

/**
 * Facts for a frozen binding array (finalized buckets are frozen), else
 * `undefined`. Only a frozen array is returned in place of a filter that would
 * keep every element: nothing can grow it under a result that aliases it.
 */
function frozenFacts(bindings: readonly BindingRef[]): FrozenBindingFacts | undefined {
  if (!Object.isFrozen(bindings)) return undefined;
  let facts = frozenBindingFacts.get(bindings);
  if (facts === undefined) {
    let anyAvailableFrom = false;
    let anyImportRestriction = false;
    for (const binding of bindings) {
      if (binding.availableFrom !== undefined) anyAvailableFrom = true;
      if (binding.via?.typeOnly || binding.via?.bindingNamespaces) anyImportRestriction = true;
    }
    facts = { anyAvailableFrom, anyImportRestriction };
    frozenBindingFacts.set(bindings, facts);
  }
  return facts;
}

/** The bindings already available at `position`. */
function availableBindings(
  all: readonly BindingRef[],
  position: SourcePosition | undefined,
): readonly BindingRef[] {
  const facts = frozenFacts(all);
  if (facts !== undefined && (position === undefined || !facts.anyAvailableFrom)) return all;
  return all.filter(
    (b) =>
      b.availableFrom === undefined ||
      position === undefined ||
      compare(b.availableFrom, position) <= 0,
  );
}

/** A value lookup cannot use a type-only import. `bindings` is frozen or a private copy. */
function usableBindings(
  bindings: readonly BindingRef[],
  purpose: NameLookupOptions['purpose'],
): readonly BindingRef[] {
  if (bindings.length === 0) return NO_BINDINGS;
  if (frozenFacts(bindings)?.anyImportRestriction === false) return bindings;
  const namespace = purpose ?? 'value';
  return bindings.filter(
    ({ via }) =>
      (namespace !== 'value' || !via?.typeOnly) &&
      (via?.bindingNamespaces?.includes(namespace) ?? true),
  );
}

/** An import claims only the namespaces its path retained. An unlinked claim
 * still owns its spelling when no import evidence narrows that declaration. */
function ownsImportOrBinding(
  selected: ScopeClaimSelection,
  bindings: readonly BindingRef[],
  imports: readonly ImportEdge[],
  visibleImports: readonly ImportEdge[],
  purpose: NameLookupOptions['purpose'] = 'value',
): boolean {
  if (visibleImports.length > 0) return true;
  if (imports.some((edge) => edge.ambiguousNamespaces?.includes(purpose))) return true;
  if (selected.status === 'selected' && selected.claims.some((claim) => claim.kind !== 'import'))
    return true;
  return bindings.some(
    ({ via }) =>
      via?.ambiguousNamespaces?.includes(purpose) ||
      (via?.bindingNamespaces?.includes(purpose) ?? true),
  );
}

/** Expose provenance only in namespaces retained by the import path. */
function usableImports(
  imports: readonly ImportEdge[],
  purpose: NonNullable<NameLookupOptions['purpose']> = 'value',
): readonly ImportEdge[] {
  if (!imports.some((edge) => edge.bindingNamespaces !== undefined)) return imports;
  return imports.filter((edge) => edge.bindingNamespaces?.includes(purpose) ?? true);
}

export function rangesOverlap(a: Range, b: Range): boolean {
  return (
    compare(a, { startLine: b.endLine, startCol: b.endCol }) < 0 &&
    compare(b, { startLine: a.endLine, startCol: a.endCol }) < 0
  );
}

function isDeclarationRead(options: NameLookupOptions) {
  return options.declarationOnly && !options.callee;
}

/** The claims a lookup can see: a callee lookup skips declarations that are never callees. */
function visibleClaims(
  scope: Scope,
  name: string,
  options: NameLookupOptions,
): readonly NameClaim[] {
  const claims = nameClaimsFor(scope, name);
  if (isDeclarationRead(options) && claims.some((c) => c.invalidatesValue))
    return claims.filter((c) => !c.invalidatesValue);
  if (options.callee !== true || !claims.some((c) => c.neverCallee === true)) return claims;
  return claims.filter((c) => c.neverCallee !== true);
}

/** Is the declaration visible at `position`? Spans replace the single activation point. */
function isAvailableAt(claim: NameClaim, position: SourcePosition | undefined): boolean {
  if (position === undefined) return true;
  const spans = claim.availableSpans;
  if (spans === undefined)
    return claim.availableFrom === undefined || compare(claim.availableFrom, position) <= 0;
  let visible = false;
  for (const boundary of spans) {
    if (compare(boundary, position) > 0) break;
    visible = !visible;
  }
  return visible;
}

/** Evaluation order of two claims of one name: by rank when both carry one, else by source order. */
const compareClaims = (a: NameClaim, b: NameClaim): number =>
  a.order !== undefined && b.order !== undefined ? a.order - b.order : compare(a.range, b.range);

/** Ownership is selected before target availability or target kind is inspected. */
export function selectClaimsAtScope(
  scope: Scope,
  name: string,
  options: NameLookupOptions = {},
): ScopeClaimSelection {
  return selectVisibleClaims(
    visibleClaims(scope, name, options),
    options.position,
    options.purpose,
  );
}

function inactiveSelection(claim: NameClaim, claims: readonly NameClaim[]): ScopeClaimSelection {
  if (claim.inactive === 'outer') return { status: 'absent', claims };
  if (claim.inactive === 'module') return { status: 'module', claims };
  return { status: 'blocked', claims };
}

function selectVisibleClaims(
  candidates: readonly NameClaim[],
  position: SourcePosition | undefined,
  purpose: NonNullable<NameLookupOptions['purpose']> = 'value',
): ScopeClaimSelection {
  if (candidates.length === 0) return NO_SELECTION;
  if (candidates.length === 1) {
    const claim = candidates[0];
    if (claim.purpose !== undefined && claim.purpose !== 'both' && claim.purpose !== purpose)
      return NO_SELECTION;
    if (!isAvailableAt(claim, position)) return inactiveSelection(claim, [claim]);
    return {
      status: claim.kind === 'blocked' && claim.redirect === undefined ? 'blocked' : 'selected',
      claims: [claim],
    };
  }
  const claims = candidates.filter(
    (c) => c.purpose === undefined || c.purpose === 'both' || c.purpose === purpose,
  );
  if (claims.length === 0) return NO_SELECTION;
  const active = claims.filter((c) => isAvailableAt(c, position));
  if (active.length === 0) {
    const first = claims.reduce((a, b) => (compareClaims(a, b) <= 0 ? a : b));
    return inactiveSelection(first, claims);
  }
  // Same-position alternatives retain ambiguity. Providers can mark uncertain
  // rebinding explicitly blocked rather than claiming a control-flow winner.
  const ordered = active.filter((c) => c.hoisted !== true);
  const relevant = ordered.length > 0 ? ordered : active;
  const latest = relevant.reduce((a, b) => (compareClaims(a, b) >= 0 ? a : b)).range;
  let selected = relevant.filter((c) => compare(c.range, latest) === 0);
  if (selected.some((c) => c.merge === true))
    selected = active.filter((c) => c.merge === true || compare(c.range, latest) === 0);
  return {
    status: selected.some((c) => c.kind === 'blocked' && c.redirect === undefined)
      ? 'blocked'
      : 'selected',
    claims: selected,
  };
}

function moduleScope(start: Scope, scopes: ScopeLookup): Scope | undefined {
  let scope: Scope | undefined = start;
  const seen = new Set<ScopeId>();
  while (scope !== undefined && !seen.has(scope.id)) {
    if (scope.kind === 'Module') return scope;
    seen.add(scope.id);
    scope = scope.parent === null ? undefined : scopes.getScope(scope.parent);
  }
  return undefined;
}
function redirectScope(
  scope: Scope,
  name: string,
  claim: NameClaim,
  scopes: ScopeLookup,
): Scope | undefined {
  if (claim.redirect === 'module') return moduleScope(scope, scopes);
  let parent = scope.parent === null ? undefined : scopes.getScope(scope.parent);
  const seen = new Set<ScopeId>();
  while (parent !== undefined && !seen.has(parent.id)) {
    seen.add(parent.id);
    if (
      parent.kind === 'Function' &&
      (nameClaimsFor(parent, name).some((c) => c.redirect === undefined) ||
        parent.lexicalNames?.has(name) ||
        parent.bindings.has(name) ||
        parent.typeBindings.has(name))
    )
      return parent;
    parent = parent.parent === null ? undefined : scopes.getScope(parent.parent);
  }
  return undefined;
}
function matchesClaim(range: Range | undefined, claim: NameClaim): boolean {
  return range === undefined || rangesOverlap(range, claim.range);
}

function matchesBindingClaim(range: Range | undefined, claim: NameClaim): boolean {
  return (
    range === undefined ||
    (compare(claim.range, range) <= 0 &&
      compare(
        { startLine: range.endLine, startCol: range.endCol },
        { startLine: claim.range.endLine, startCol: claim.range.endCol },
      ) <= 0)
  );
}

/** A fact inferred from an assigned value; it describes a value, never a declaration. */
const isInferredWrite = (source: TypeRef['source']): boolean =>
  source === 'assignment-inferred' || source === 'constructor-inferred';

/** Any inferred fact, including types propagated from a receiver. */
const isInferredFact = (source: TypeRef['source']): boolean =>
  isInferredWrite(source) || source === 'receiver-propagated';

function blockedLexicalClaim(
  scope: Scope,
  name: string,
  position: SourcePosition | undefined,
  claims: readonly NameClaim[],
): NameClaimResult {
  const result = { ...ABSENT, status: 'blocked' as const, scope, claims };
  const write = typeBindingTakeoverAt(scope, name, position);
  // A blocking declaration can itself clear a value. A write from an earlier
  // declaration cannot explain a later stop at a different source range.
  if (write?.declaration === undefined || write.type !== undefined) return result;
  const anchor = write.declaration;
  if (claims.some((claim) => rangesOverlap(claim.range, anchor)))
    return { ...result, fromTakeover: true };
  return result;
}

function bindingsForSelection(
  bindings: readonly BindingRef[],
  selected: ScopeClaimSelection,
  nameClaims: readonly NameClaim[],
): readonly BindingRef[] {
  if (bindings.length === 0) return bindings;
  if (selected.status === 'selected') {
    return bindings.filter((binding) =>
      selected.claims.some((claim) =>
        claim.kind === 'import'
          ? binding.via !== undefined && matchesClaim(binding.via.atRange, claim)
          : claim.kind === 'binding' &&
            (binding.origin === 'local' || binding.declarationRange !== undefined) &&
            matchesBindingClaim(binding.declarationRange, claim),
      ),
    );
  }
  if (nameClaims.length === 0) return bindings;
  // An inactive declaration must not reappear through the legacy bindings.
  return bindings.filter(
    ({ availableFrom, declarationRange }) =>
      availableFrom !== undefined &&
      declarationRange !== undefined &&
      !nameClaims.some((claim) => rangesOverlap(claim.range, declarationRange)),
  );
}

function importsForSelection(
  imports: readonly ImportEdge[],
  selected: ScopeClaimSelection,
  hasClaimsForName: boolean,
): readonly ImportEdge[] {
  if (selected.status !== 'selected') return hasClaimsForName ? NO_IMPORTS : imports;
  return imports.filter((edge) =>
    selected.claims.some((claim) => claim.kind === 'import' && matchesClaim(edge.atRange, claim)),
  );
}

export function lookupLexicalName(
  startScope: ScopeId,
  name: string,
  sources: NameClaimSources,
  options: NameLookupOptions = {},
): NameClaimResult {
  let id: ScopeId | null = startScope;
  let position = options.position;
  let forcedClaims: readonly NameClaim[] | undefined;
  let carriedConstructor: TypeRef | undefined;
  const visited = new Set<ScopeId>();
  while (id !== null && !visited.has(id)) {
    visited.add(id);
    const scope = sources.scopes.getScope(id);
    if (scope === undefined) return { ...ABSENT, status: 'blocked' };
    if (
      scope.kind === 'Object' ||
      (id !== startScope &&
        ((scope.lookupPolicy?.skipFromChildren &&
          !scope.lookupPolicy.visibleNamesFromChildren?.includes(name)) ||
          (options.skipEnclosingClasses && scope.kind === 'Class')))
    ) {
      id = scope.lookupPolicy?.parentScope ?? scope.parent;
      continue;
    }
    // Visibility depends on the callee flag. Source position affects the
    // selection within this group, so ownership can reuse the same group.
    const nameClaims = visibleClaims(scope, name, options);
    const hasClaimsForName = nameClaims.length > 0;
    let selected: ScopeClaimSelection = NO_SELECTION;
    if (forcedClaims !== undefined) {
      selected = { status: 'selected', claims: forcedClaims };
      forcedClaims = undefined;
    } else if (hasClaimsForName) {
      selected = selectVisibleClaims(nameClaims, position, options.purpose);
    }
    const redirected =
      selected.claims.length === 0
        ? undefined
        : selected.claims.find((c) => c.redirect !== undefined);
    if (redirected !== undefined) {
      const target = redirectScope(scope, name, redirected, sources.scopes);
      if (target === undefined || target.id === id)
        return { ...ABSENT, status: 'blocked', scope, claims: selected.claims };
      if (selected.status === 'selected' && redirected.kind !== 'blocked') {
        forcedClaims = selected.claims.map((c) => ({ ...c, redirect: undefined }));
      }
      id = target.id;
      position = undefined;
      continue;
    }
    if (selected.status === 'module') {
      const target = moduleScope(scope, sources.scopes);
      if (target === undefined || target.id === id)
        return { ...ABSENT, status: 'blocked', scope, claims: selected.claims };
      let skipped: Scope | undefined = scope;
      const skippedIds = new Set<ScopeId>();
      while (skipped !== undefined && skipped.id !== target.id && !skippedIds.has(skipped.id)) {
        skippedIds.add(skipped.id);
        if (skipped.lookupPolicy?.deferParentActivation && !options.preservePosition)
          position = undefined;
        skipped = skipped.parent === null ? undefined : sources.scopes.getScope(skipped.parent);
      }
      id = target.id;
      continue;
    }
    if (selected.status === 'blocked')
      return blockedLexicalClaim(scope, name, position, selected.claims);
    const allBindings =
      sources.bindingsAt?.(scope, name) ?? scope.bindings.get(name) ?? NO_BINDINGS;
    const allImports = importsFor(sources.importsAt?.(scope) ?? scope.imports ?? NO_IMPORTS, name);
    const bindings =
      allBindings.length === 0
        ? NO_BINDINGS
        : bindingsForSelection(availableBindings(allBindings, position), selected, nameClaims);
    const imports =
      allImports.length === 0
        ? NO_IMPORTS
        : importsForSelection(allImports, selected, hasClaimsForName);
    // A later declaration can take over a parameter's name in the
    // parameter's own scope from its position on (#4483). Read it at the
    // lookup's current position, which a redirect or a deferred parent clears.
    const takeover = typeBindingTakeoverAt(scope, name, position);
    const ownType = takeover !== undefined ? takeover.type : scope.typeBindings.get(name);
    // A takeover whose value has no known type still owns the name over its
    // span: the local holds that value, never an enclosing binding. Under
    // complete claims a fact without a claim is a write. Following an alias
    // may copy the source's annotation, but cannot give the write ownership
    // of a declaration. Receiver lookups still need the copied type.
    const typeFactOwnsName = scope.lookupPolicy?.nameClaimsComplete
      ? !isDeclarationRead(options) && ownType !== undefined && !isInferredWrite(ownType.source)
      : ownType !== undefined || takeover !== undefined;
    const visibleImports = imports.length === 0 ? imports : usableImports(imports, options.purpose);
    const ownsDeclaration =
      bindings.length === 0 && imports.length === 0
        ? selected.status === 'selected'
        : ownsImportOrBinding(selected, bindings, imports, visibleImports, options.purpose);
    const owns =
      ownsDeclaration ||
      scope.ownsReceivers?.has(name) === true ||
      (!hasClaimsForName && (scope.lexicalNames?.has(name) === true || typeFactOwnsName));
    if (owns) {
      let typeBinding = ownType;
      if (
        selected.status === 'selected' &&
        ownType?.bindingRange !== undefined &&
        !selected.claims.some(
          (c) =>
            c.kind === 'import' ||
            (c.kind === 'binding' && rangesOverlap(c.range, ownType.bindingRange!)),
        )
      ) {
        // A later assignment can infer the type of the already-owned binding.
        // Check ownership after that fact binds its value, not at the producer's
        // lookup position: a later shadowing let still reads the earlier binding
        // in its initializer, but must not lend that binding its inferred type.
        const factClaims = isInferredWrite(ownType.source)
          ? selectClaimsAtScope(scope, name, {
              ...options,
              position: {
                startLine: ownType.bindingRange.endLine,
                startCol: ownType.bindingRange.endCol,
              },
            })
          : undefined;
        if (
          factClaims?.status !== 'selected' ||
          factClaims.claims.length !== selected.claims.length ||
          !selected.claims.every(
            (claim) => claim.kind === 'binding' && factClaims.claims.includes(claim),
          )
        )
          typeBinding = undefined;
      }
      // Inferred writes do not declare bindings. Preserve the nearest write's
      // complete lookup anchor, but never replace the owner's declared type.
      if (
        carriedConstructor !== undefined &&
        (typeBinding === undefined || isInferredFact(typeBinding.source))
      )
        typeBinding = carriedConstructor;
      // A value assignment cannot supply a type to a separate type-only
      // declaration, even when both declarations share a scope and name.
      if (
        options.purpose === 'type' &&
        typeBinding &&
        isInferredWrite(typeBinding.source) &&
        selected.status === 'selected' &&
        selected.claims.every((claim) => claim.purpose === 'type')
      )
        typeBinding = undefined;
      const usable = usableBindings(bindings, options.purpose);
      const result: NameClaimResult = {
        status:
          usable.length > 0 ||
          visibleImports.some(
            (e) =>
              e.kind === 'namespace' && importEdgeNamesFiles(e) && e.linkStatus !== 'unresolved',
          )
            ? 'resolved'
            : 'blocked',
        scope,
        typeBinding,
        bindings: usable,
        imports: visibleImports,
        claims: selected.claims,
      };
      // Only the winning write contributes provenance, including a write with no type.
      if (takeover !== undefined && takeover.type === typeBinding)
        return { ...result, fromTakeover: true };
      return result;
    }
    if (
      scope.lookupPolicy?.nameClaimsComplete &&
      !hasClaimsForName &&
      ownType?.source === 'constructor-inferred'
    )
      carriedConstructor ??= ownType;
    if (scope.lookupPolicy?.deferParentActivation && !options.preservePosition)
      position = undefined;
    id = scope.lookupPolicy?.parentScope ?? scope.parent;
  }
  // A write to an undeclared name declares nothing, but it still carries the
  // value's type to reads inside the writing scope.
  if (carriedConstructor === undefined)
    return id === null ? ABSENT : { ...ABSENT, status: 'blocked' };
  return id === null
    ? { ...ABSENT, typeBinding: carriedConstructor }
    : { ...ABSENT, typeBinding: carriedConstructor, status: 'blocked' };
}
