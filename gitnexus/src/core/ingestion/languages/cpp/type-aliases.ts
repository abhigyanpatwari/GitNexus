import type {
  Callsite,
  ParsedFile,
  Range,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { isClassLike, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { cppArityCompatibility } from './arity.js';
import { cppClassScopeId } from './using-bindings.js';

const TYPE_NAME = /^(?:::)?[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*$/;
const MAX_ALIAS_DEPTH = 8;
const aliasScopes = new WeakMap<ScopeResolutionIndexes, Map<string, ScopeId>>();

/** Remember where each alias was declared so a later receiver can look up its target there. */
export function populateCppTypeAliasScopes(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  const scopes = new Map<string, ScopeId>();
  for (const file of parsedFiles) {
    for (const scope of file.scopes) {
      for (const def of scope.ownedDefs) {
        if (isAlias(def)) scopes.set(def.nodeId, scope.id);
      }
    }
  }
  aliasScopes.set(indexes, scopes);
}

interface AliasCallsite extends Callsite {
  readonly atRange?: Range;
}

function isAlias(def: SymbolDefinition): boolean {
  return def.type === 'Typedef' || def.type === 'TypeAlias';
}

function targetSpelling(def: SymbolDefinition): string | undefined {
  const raw = def.declaredType?.trim();
  if (raw === undefined || !TYPE_NAME.test(raw)) return undefined;
  return raw.replace(/^::/, '');
}

function positionOf(
  callsite: Callsite | undefined,
): Pick<Range, 'startLine' | 'startCol'> | undefined {
  const range = (callsite as AliasCallsite | undefined)?.atRange;
  return range === undefined ? undefined : { startLine: range.startLine, startCol: range.startCol };
}

function declaredBefore(
  binding: {
    readonly availableFrom?: Pick<Range, 'startLine' | 'startCol'>;
    readonly declarationRange?: Range;
    readonly def: SymbolDefinition;
  },
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
): boolean {
  if (position === undefined) return true;
  const at =
    binding.availableFrom ??
    binding.declarationRange ??
    binding.def.declarationRange ??
    binding.def.nameRange;
  if (at === undefined) return true;
  return (
    at.startLine < position.startLine ||
    (at.startLine === position.startLine && at.startCol <= position.startCol)
  );
}

function visibleClaim(
  start: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
) {
  let current: ScopeId | null = start;
  const seen = new Set<ScopeId>();
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    const claim = lookupNameClaim(current, name, scopes, { position, purpose: 'type' });
    const bindings = claim.bindings.filter((binding) => declaredBefore(binding, position));
    const onlyLaterDeclarations =
      position !== undefined &&
      claim.bindings.length > 0 &&
      bindings.length === 0 &&
      claim.imports.length === 0;
    if (!onlyLaterDeclarations && (claim.status !== 'absent' || bindings.length > 0))
      return { ...claim, bindings };
    const scope = scopes.scopeTree.getScope(current);
    current = scope?.lookupPolicy?.parentScope ?? scope?.parent ?? null;
  }
  return undefined;
}

function declarationScope(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
): ScopeId | undefined {
  const recorded = aliasScopes.get(scopes)?.get(def.nodeId);
  if (recorded !== undefined) return recorded;
  for (const file of parsedFiles) {
    if (file.filePath !== def.filePath) continue;
    for (const scope of file.scopes) {
      if (scope.ownedDefs.some((owned) => owned.nodeId === def.nodeId)) return scope.id;
    }
  }
  return undefined;
}

function uniqueDefs(defs: readonly SymbolDefinition[]): SymbolDefinition[] {
  return [...new Map(defs.map((def) => [def.nodeId, def])).values()];
}

function classNamed(
  spelling: string,
  fromScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
): SymbolDefinition | 'ambiguous' | undefined {
  if (!spelling.includes('::')) {
    const claim = visibleClaim(fromScope, spelling, scopes, position);
    const classes = uniqueDefs(
      (claim?.bindings ?? [])
        .filter((binding) => isClassLike(binding.def.type))
        .map((binding) => binding.def),
    );
    if (classes.length > 1) return 'ambiguous';
    if (classes.length === 1) return classes[0];
    return undefined;
  }
  const parts = spelling.split('::');
  const simple = parts.at(-1);
  if (simple === undefined) return undefined;
  const namespace = parts.slice(0, -1).join('.');
  const matches: SymbolDefinition[] = [];
  for (const file of parsedFiles) {
    for (const scope of file.scopes) {
      if (scope.kind !== 'Class') continue;
      const def = scope.ownedDefs.find((owned) => isClassLike(owned.type));
      if (def === undefined) continue;
      const name = def.qualifiedName?.split('.').at(-1) ?? def.qualifiedName;
      if (name !== simple) continue;
      if (namespacePath(scope.id, scopes) === namespace) matches.push(def);
    }
  }
  const unique = uniqueDefs(matches);
  if (unique.length > 1) return 'ambiguous';
  if (unique.length === 1) return unique[0];
  return undefined;
}

function namespacePath(scopeId: ScopeId, scopes: ScopeResolutionIndexes): string {
  const parts: string[] = [];
  let current = scopes.scopeTree.getScope(scopeId)?.parent ?? null;
  const seen = new Set<ScopeId>();
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    const scope = scopes.scopeTree.getScope(current);
    if (scope === undefined) break;
    if (scope.kind === 'Namespace') {
      const name = scope.ownedDefs.find((def) => def.type === 'Namespace')?.qualifiedName;
      if (name !== undefined) parts.unshift(name.slice(name.lastIndexOf('.') + 1));
    }
    current = scope.parent;
  }
  return parts.join('.');
}

function chaseAlias(
  alias: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
  seen: Set<string>,
): SymbolDefinition | 'ambiguous' | undefined {
  if (seen.has(alias.nodeId) || seen.size >= MAX_ALIAS_DEPTH) return undefined;
  seen.add(alias.nodeId);
  const spelling = targetSpelling(alias);
  const owner = declarationScope(alias, scopes, parsedFiles);
  if (spelling === undefined || owner === undefined) return undefined;
  const direct = classNamed(spelling, owner, scopes, parsedFiles, position);
  if (direct !== undefined) return direct;
  if (spelling.includes('::')) return undefined;
  const claim = visibleClaim(owner, spelling, scopes, undefined);
  const aliases = uniqueDefs(
    (claim?.bindings ?? []).filter((binding) => isAlias(binding.def)).map((binding) => binding.def),
  );
  if (aliases.length > 1) return 'ambiguous';
  const next = aliases[0];
  if (next !== undefined) return chaseAlias(next, scopes, parsedFiles, position, seen);
  return undefined;
}

function membersNamed(
  owner: SymbolDefinition,
  memberName: string,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition[] {
  const found: SymbolDefinition[] = [];
  for (const ownerId of [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)]) {
    const scopeId = cppClassScopeId(scopes, ownerId);
    const scope = scopeId === undefined ? undefined : scopes.scopeTree.getScope(scopeId);
    for (const binding of scope?.bindings.get(memberName) ?? []) {
      if (binding.def.type === 'Method' || binding.def.type === 'Function') found.push(binding.def);
    }
    if (found.length > 0) break;
  }
  return uniqueDefs(found);
}

/** Resolve `Alias::member()` when `Alias` names one type alias of a class. */
export function resolveCppTypeAliasMember(
  receiverName: string,
  memberName: string,
  callerScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  callsite?: Callsite,
): SymbolDefinition | 'ambiguous' | undefined {
  if (receiverName.includes('::')) return undefined;
  const position = positionOf(callsite);
  const claim = visibleClaim(callerScope, receiverName, scopes, position);
  if (claim === undefined) return undefined;
  const aliases = uniqueDefs(
    claim.bindings.filter((binding) => isAlias(binding.def)).map((binding) => binding.def),
  );
  const classes = claim.bindings.filter((binding) => isClassLike(binding.def.type));
  if (aliases.length === 0 || classes.length > 0) return undefined;
  if (aliases.length > 1) return 'ambiguous';
  const alias = aliases[0];
  if (alias === undefined) return undefined;
  const owner = chaseAlias(alias, scopes, parsedFiles, position, new Set());
  if (owner === undefined || owner === 'ambiguous') return owner;
  const members = membersNamed(owner, memberName, scopes);
  if (members.length === 0) return undefined;
  const compatible =
    callsite === undefined
      ? members
      : members.filter((member) => cppArityCompatibility(member, callsite) !== 'incompatible');
  if (compatible.length === 1) return compatible[0];
  if (compatible.length > 1) return 'ambiguous';
  return undefined;
}

/** Select the class behind an alias-typed receiver. Null means the alias is
 * visible but does not name one class, so a same-named class must not answer. */
export function cppAliasReceiverOwner(
  receiver: TypeRef,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | null | undefined {
  const spelling = receiver.rawName;
  if (spelling.includes('::') || !TYPE_NAME.test(spelling)) return undefined;
  const claim = visibleClaim(receiver.declaredAtScope, spelling, scopes, receiver.lookupPosition);
  if (claim === undefined) return undefined;
  const aliases = uniqueDefs(
    claim.bindings.filter((binding) => isAlias(binding.def)).map((binding) => binding.def),
  );
  if (aliases.length === 0) return undefined;
  if (aliases.length > 1 || claim.bindings.some((binding) => isClassLike(binding.def.type)))
    return null;
  const alias = aliases[0];
  if (alias === undefined) return null;
  const owner = chaseAlias(alias, scopes, [], receiver.lookupPosition, new Set());
  if (owner === undefined || owner === 'ambiguous') return null;
  return owner;
}
