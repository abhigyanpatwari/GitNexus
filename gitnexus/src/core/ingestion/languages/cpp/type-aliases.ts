import type {
  Callsite,
  ParsedFile,
  Range,
  ReferenceSite,
  Scope,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { isClassLike } from '../../scope-resolution/scope/walkers.js';
import { cppArityCompatibility } from './arity.js';
import { isCppAnonymousNamespaceScope } from './file-local-linkage.js';
import { cppHeaderVisibleBefore } from './include-closure.js';
import { enclosingNamespaces, isCppInlineNamespaceScope } from './inline-namespaces.js';
import { cppClassScopeId } from './using-bindings.js';

const TYPE_NAME = /^(?:::)?[A-Za-z_]\w*(?:(?:::|\.)[A-Za-z_]\w*)*$/;
const MAX_ALIAS_DEPTH = 8;
const aliasScopes = new WeakMap<ScopeResolutionIndexes, Map<string, ScopeId>>();
const aliasFiles = new WeakMap<ScopeResolutionIndexes, readonly ParsedFile[]>();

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
  aliasFiles.set(indexes, parsedFiles);
}

interface AliasCallsite extends Callsite {
  readonly atRange?: Range;
  readonly rawQualifiedName?: string;
}

function isAlias(def: SymbolDefinition): boolean {
  return def.type === 'Typedef' || def.type === 'TypeAlias';
}

function filesOf(
  scopes: ScopeResolutionIndexes,
  parsedFiles?: readonly ParsedFile[],
): readonly ParsedFile[] {
  return parsedFiles ?? aliasFiles.get(scopes) ?? [];
}

function normalizeSpelling(raw: string): string {
  return raw.trim().replace(/^::/, '').replaceAll('.', '::');
}

function targetSpelling(def: SymbolDefinition): string | undefined {
  const raw = def.declaredType?.trim();
  if (raw === undefined || !TYPE_NAME.test(raw)) return undefined;
  return normalizeSpelling(raw);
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

function uniqueDefs(defs: readonly SymbolDefinition[]): SymbolDefinition[] {
  return [...new Map(defs.map((def) => [def.nodeId, def])).values()];
}

interface NamedBinding {
  readonly availableFrom?: Pick<Range, 'startLine' | 'startCol'>;
  readonly declarationRange?: Range;
  readonly def: SymbolDefinition;
}

function scopeBindings(
  scope: Scope,
  name: string,
  scopes: ScopeResolutionIndexes,
): readonly NamedBinding[] {
  const found = [
    ...(scope.bindings.get(name) ?? []),
    ...(scopes.bindings.get(scope.id)?.get(name) ?? []),
    ...(scopes.bindingAugmentations.get(scope.id)?.get(name) ?? []),
  ];
  return [...new Map(found.map((binding) => [binding.def.nodeId, binding])).values()];
}

function nestedIn(scopeId: ScopeId, ancestorId: ScopeId, scopes: ScopeResolutionIndexes): boolean {
  let current: ScopeId | null = scopeId;
  const seen = new Set<ScopeId>();
  while (current !== null && !seen.has(current)) {
    if (current === ancestorId) return true;
    seen.add(current);
    const scope = scopes.scopeTree.getScope(current);
    current = scope?.lookupPolicy?.parentScope ?? scope?.parent ?? null;
  }
  return false;
}

function importedHere(
  scope: Scope,
  name: string,
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): boolean {
  return (scopes.bindingAugmentations.get(scope.id)?.get(name) ?? []).some(
    (binding) => binding.def.nodeId === def.nodeId,
  );
}

/** A using site is ordered in the caller file. A header declaration is not. */
function bindingBefore(
  binding: NamedBinding,
  callerFile: string | undefined,
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
): boolean {
  if (position === undefined) return true;
  if (binding.availableFrom !== undefined) return declaredBefore(binding, position);
  if (callerFile !== undefined && binding.def.filePath !== callerFile) return true;
  return declaredBefore(binding, position);
}

function unqualifiedBindingVisible(
  binding: NamedBinding,
  scope: Scope,
  name: string,
  callerScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
): boolean {
  const callerFile = scopes.scopeTree.getScope(callerScope)?.filePath;
  if (!bindingBefore(binding, callerFile, position)) return false;
  if (!visibleFrom(binding.def, callerScope, scopes, position)) return false;
  const ownerId = nameScope(binding.def, scopes, parsedFiles);
  const owner = ownerId === undefined ? undefined : scopes.scopeTree.getScope(ownerId);
  if (owner?.kind !== 'Namespace' && owner?.kind !== 'Class') return true;
  if (importedHere(scope, name, binding.def, scopes)) return true;
  if (
    owner.kind === 'Namespace' &&
    isCppAnonymousNamespaceScope(owner.id) &&
    callerFile === owner.filePath
  ) {
    return true;
  }
  return nestedIn(scope.id, owner.id, scopes);
}

/** Lexical and using-declaration lookup. Namespace members stay out unless the
 * caller is inside that namespace or a using declaration imported the name. */
function visibleClaim(
  start: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
) {
  let current: ScopeId | null = start;
  const seen = new Set<ScopeId>();
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    const scope = scopes.scopeTree.getScope(current);
    if (scope === undefined) break;
    const claim = scopeBindings(scope, name, scopes);
    const bindings = claim.filter((binding) =>
      unqualifiedBindingVisible(binding, scope, name, start, scopes, parsedFiles, position),
    );
    const onlyLaterDeclarations =
      position !== undefined && claim.length > 0 && bindings.length === 0;
    if (!onlyLaterDeclarations && bindings.length > 0) return { bindings };
    current = scope.lookupPolicy?.parentScope ?? scope.parent ?? null;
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

/** A class name is introduced in the enclosing scope, not inside the class body. */
function nameScope(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
): ScopeId | undefined {
  const owned = declarationScope(def, scopes, parsedFiles);
  if (owned === undefined || !isClassLike(def.type)) return owned;
  return scopes.scopeTree.getScope(owned)?.parent ?? owned;
}

function visibleFrom(
  def: SymbolDefinition,
  callerScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
): boolean {
  const caller = scopes.scopeTree.getScope(callerScope);
  if (caller === undefined) return false;
  if (caller.filePath === def.filePath) return true;
  const line = position?.startLine ?? caller.range.startLine;
  return cppHeaderVisibleBefore(scopes, caller.filePath, line, def.filePath);
}

function ownerPath(scopeId: ScopeId, scopes: ScopeResolutionIndexes): string {
  const parts: string[] = [];
  let current = scopes.scopeTree.getScope(scopeId)?.parent ?? null;
  const seen = new Set<ScopeId>();
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    const scope = scopes.scopeTree.getScope(current);
    if (scope === undefined) break;
    if (scope.kind === 'Namespace' || scope.kind === 'Class') {
      const def = scope.ownedDefs.find(
        (owned) => owned.type === 'Namespace' || isClassLike(owned.type),
      );
      const qualified = def?.qualifiedName;
      if (qualified !== undefined) parts.unshift(qualified.slice(qualified.lastIndexOf('.') + 1));
    }
    current = scope.parent;
  }
  return parts.join('.');
}

function namespacePathOf(scope: Scope, scopes: ScopeResolutionIndexes): string {
  const parts: string[] = [];
  let current: Scope | undefined = scope;
  const seen = new Set<ScopeId>();
  while (current !== undefined && !seen.has(current.id)) {
    seen.add(current.id);
    if (current.kind === 'Namespace') {
      const name = current.ownedDefs.find((def) => def.type === 'Namespace')?.qualifiedName;
      if (name !== undefined) parts.unshift(name.slice(name.lastIndexOf('.') + 1));
    }
    current = current.parent === null ? undefined : scopes.scopeTree.getScope(current.parent);
  }
  return parts.join('.');
}

function classNamed(
  spelling: string,
  fromScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
): SymbolDefinition | 'ambiguous' | undefined {
  if (!spelling.includes('::')) {
    const claim = visibleClaim(fromScope, spelling, scopes, parsedFiles, position);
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
  const owner = parts.slice(0, -1).join('.');
  const matches: SymbolDefinition[] = [];
  for (const file of parsedFiles) {
    for (const scope of file.scopes) {
      if (scope.kind !== 'Class') continue;
      const def = scope.ownedDefs.find((owned) => isClassLike(owned.type));
      if (def === undefined || !visibleFrom(def, fromScope, scopes, position)) continue;
      const name = def.qualifiedName?.split('.').at(-1) ?? def.qualifiedName;
      if (name !== simple) continue;
      if (ownerPath(scope.id, scopes) === owner) matches.push(def);
    }
  }
  const unique = uniqueDefs(matches);
  if (unique.length > 1) return 'ambiguous';
  if (unique.length === 1) return unique[0];
  return undefined;
}

function qualifierCandidates(
  qualifier: string,
  callerScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  absolute: boolean,
): string[] {
  if (absolute || qualifier === '') return [qualifier];
  const candidates = [qualifier];
  const enclosing = enclosingNamespaces(scopes, callerScope, 'callable');
  for (let length = enclosing.length; length > 0; length--) {
    candidates.push([...enclosing.slice(0, length), qualifier].join('.'));
  }
  return candidates;
}

function namespaceScopesNamed(
  path: string,
  parsedFiles: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
): Scope[] {
  const found: Scope[] = [];
  for (const file of parsedFiles) {
    for (const scope of file.scopes) {
      if (scope.kind !== 'Namespace') continue;
      if (namespacePathOf(scope, scopes) === path) found.push(scope);
    }
  }
  return found;
}

function aliasesInNamespace(
  roots: readonly Scope[],
  name: string,
  parsedFiles: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  callerScope: ScopeId,
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
): SymbolDefinition[] {
  const found: SymbolDefinition[] = [];
  const pending = [...roots];
  const seen = new Set<ScopeId>();
  while (pending.length > 0) {
    const scope = pending.pop();
    if (scope === undefined || seen.has(scope.id)) continue;
    seen.add(scope.id);
    for (const def of scope.ownedDefs) {
      if (!isAlias(def)) continue;
      const simple = def.qualifiedName?.split('.').at(-1);
      if (simple !== name && def.qualifiedName !== name) continue;
      if (
        position !== undefined &&
        def.filePath === scopes.scopeTree.getScope(callerScope)?.filePath &&
        !declaredBefore({ def }, position)
      ) {
        continue;
      }
      if (visibleFrom(def, callerScope, scopes, position)) found.push(def);
    }
    for (const file of parsedFiles) {
      for (const child of file.scopes) {
        if (child.parent === scope.id && isCppInlineNamespaceScope(child.id)) pending.push(child);
      }
    }
  }
  return uniqueDefs(found);
}

function qualifiedAlias(
  spelling: string,
  callerScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
): SymbolDefinition | 'ambiguous' | undefined {
  const absolute = spelling.startsWith('::') || spelling.startsWith('.');
  const normalized = normalizeSpelling(spelling);
  const parts = normalized.split('::').filter(Boolean);
  const name = parts.at(-1);
  if (name === undefined || parts.length < 2) return undefined;
  const qualifier = parts.slice(0, -1).join('.');
  for (const path of qualifierCandidates(qualifier, callerScope, scopes, absolute)) {
    const aliases = aliasesInNamespace(
      namespaceScopesNamed(path, parsedFiles, scopes),
      name,
      parsedFiles,
      scopes,
      callerScope,
      position,
    );
    if (aliases.length > 1) return 'ambiguous';
    if (aliases.length === 1) return aliases[0];
  }
  return undefined;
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
  if (spelling.includes('::')) {
    const next = qualifiedAlias(spelling, owner, scopes, parsedFiles, position);
    if (next === undefined || next === 'ambiguous') return next;
    return chaseAlias(next, scopes, parsedFiles, position, seen);
  }
  const claim = visibleClaim(owner, spelling, scopes, parsedFiles, undefined);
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

function writtenReceiver(
  receiverName: string,
  memberName: string,
  callsite: Callsite | undefined,
): string {
  const raw = (callsite as AliasCallsite | ReferenceSite | undefined)?.rawQualifiedName;
  if (raw !== undefined) {
    const cut = raw.lastIndexOf('::');
    if (cut >= 0 && raw.slice(cut + 2) === memberName) return raw.slice(0, cut);
  }
  return receiverName;
}

function resolveAlias(
  spelling: string,
  callerScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
): SymbolDefinition | 'ambiguous' | null | undefined {
  const qualified = spelling.includes('::') || spelling.includes('.') || spelling.startsWith('::');
  if (qualified) {
    const alias = qualifiedAlias(spelling, callerScope, scopes, parsedFiles, position);
    if (alias === undefined) return undefined;
    if (alias === 'ambiguous') return 'ambiguous';
    return chaseAlias(alias, scopes, parsedFiles, position, new Set()) ?? null;
  }
  const claim = visibleClaim(callerScope, spelling, scopes, parsedFiles, position);
  if (claim !== undefined) {
    const aliases = uniqueDefs(
      claim.bindings.filter((binding) => isAlias(binding.def)).map((binding) => binding.def),
    );
    const classes = claim.bindings.filter((binding) => isClassLike(binding.def.type));
    if (aliases.length === 0 || classes.length > 0) return undefined;
    if (aliases.length > 1) return 'ambiguous';
    const alias = aliases[0];
    if (alias === undefined) return undefined;
    return chaseAlias(alias, scopes, parsedFiles, position, new Set()) ?? null;
  }
  const alias = aliasInEnclosingNamespaces(spelling, callerScope, scopes, parsedFiles, position);
  if (alias === undefined) return undefined;
  if (alias === 'ambiguous') return 'ambiguous';
  return chaseAlias(alias, scopes, parsedFiles, position, new Set()) ?? null;
}

/** A reopened namespace sees aliases declared in another part of that namespace. */
function aliasInEnclosingNamespaces(
  name: string,
  callerScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
): SymbolDefinition | 'ambiguous' | undefined {
  const enclosing = enclosingNamespaces(scopes, callerScope, 'callable');
  for (let length = enclosing.length; length > 0; length--) {
    const aliases = aliasesInNamespace(
      namespaceScopesNamed(enclosing.slice(0, length).join('.'), parsedFiles, scopes),
      name,
      parsedFiles,
      scopes,
      callerScope,
      position,
    );
    if (aliases.length > 1) return 'ambiguous';
    if (aliases.length === 1) return aliases[0];
  }
  return undefined;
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
  const position = positionOf(callsite);
  const spelling = writtenReceiver(receiverName, memberName, callsite);
  const owner = resolveAlias(spelling, callerScope, scopes, parsedFiles, position);
  if (owner === undefined || owner === null) return undefined;
  if (owner === 'ambiguous') return 'ambiguous';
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
  const spelling = receiver.declaredSpelling ?? receiver.rawName;
  if (!TYPE_NAME.test(spelling) && !TYPE_NAME.test(spelling.replaceAll('.', '::')))
    return undefined;
  const owner = resolveAlias(
    spelling,
    receiver.declaredAtScope,
    scopes,
    filesOf(scopes),
    receiver.lookupPosition,
  );
  if (owner === undefined) return undefined;
  if (owner === null || owner === 'ambiguous') return null;
  return owner;
}
