/**
 * Simple Lua hooks shared between `luaProvider` and `luaScopeResolver`.
 */

import type {
  BindingRef,
  Callsite,
  CaptureMatch,
  ParsedFile,
  ParsedImport,
  Range,
  ReferenceSite,
  Scope,
  ScopeId,
  ScopeTree,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
  UnionReceiver,
} from '../../scope-resolution/contract/scope-resolver.js';
import { selectedCallKey } from '../../scope-resolution/passes/provider-call-outcome.js';
import { rangePosKey } from './ast-utils.js';
import { applyLuaCaptureSideChannel, getLuaSideChannel } from './side-channel.js';

function rangesEqual(a: Range | undefined, b: Range | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.startLine === b.startLine &&
    a.startCol === b.startCol &&
    a.endLine === b.endLine &&
    a.endCol === b.endCol
  );
}

function moduleScopeIdOf(innermost: Scope, scopeTree: ScopeTree): ScopeId {
  let cur: Scope | undefined = innermost;
  while (cur?.parent !== null && cur?.parent !== undefined) {
    const next = scopeTree.getScope(cur.parent);
    if (!next) break;
    cur = next;
  }
  return cur?.id ?? innermost.id;
}

function enclosingFunctionScopeId(innermost: Scope, scopeTree: ScopeTree): ScopeId | null {
  let cur: Scope | undefined = innermost;
  while (cur) {
    if (cur.kind === 'Function') return cur.id;
    cur = cur.parent !== null ? scopeTree.getScope(cur.parent) : undefined;
  }
  return null;
}

export function luaBindingScopeFor(
  match: CaptureMatch,
  innermost: Scope,
  scopeTree: ScopeTree,
): ScopeId | null {
  if (
    match['@type-binding.self'] !== undefined ||
    match['@type-binding.parameter'] !== undefined ||
    match['@type-binding.field'] !== undefined
  ) {
    return innermost.id;
  }
  if (match['@declaration.is-synthetic']?.text === 'true' && match['@declaration.class']) {
    return enclosingFunctionScopeId(innermost, scopeTree) ?? innermost.id;
  }
  if (
    (match['@declaration.function'] ||
      (match['@declaration.class'] && match['@declaration.is-synthetic']?.text !== 'true')) &&
    match['@declaration.global']?.text === 'true'
  ) {
    return moduleScopeIdOf(innermost, scopeTree);
  }
  return null;
}

export function luaImportOwningScope(
  parsed: ParsedImport,
  innermost: Scope,
  scopeTree: ScopeTree,
): ScopeId | null {
  return parsed.global === true ? moduleScopeIdOf(innermost, scopeTree) : null;
}

export function luaArityCompatibility(
  callsite: Callsite,
  _def: SymbolDefinition,
): 'compatible' | 'unknown' | 'incompatible' {
  return callsite.arity === undefined || !Number.isFinite(callsite.arity) || callsite.arity < 0
    ? 'unknown'
    : 'compatible';
}

export const luaReceiverBinding = (functionScope: Scope): TypeRef | null =>
  functionScope.typeBindings.get('self') ?? null;

const BINDING_ORIGIN_TIER: Readonly<Record<BindingRef['origin'], number>> = {
  local: 0,
  namespace: 1,
  import: 2,
  reexport: 3,
  wildcard: 4,
};

export function luaScopeMergeBindings(
  existing: readonly BindingRef[],
  incoming: readonly BindingRef[],
  _scopeId: ScopeId,
): BindingRef[] {
  const all = [...existing, ...incoming];
  if (all.length === 0) return [];
  let bestTier = 99;
  for (const b of all) {
    const t = BINDING_ORIGIN_TIER[b.origin] ?? 99;
    if (t < bestTier) bestTier = t;
  }
  const byNode = new Map<string, BindingRef>();
  for (const b of all) {
    if ((BINDING_ORIGIN_TIER[b.origin] ?? 99) !== bestTier) continue;
    if (!byNode.has(b.def.nodeId)) byNode.set(b.def.nodeId, b);
  }
  return [...byNode.values()].sort((a, b) =>
    a.def.nodeId < b.def.nodeId ? -1 : a.def.nodeId > b.def.nodeId ? 1 : 0,
  );
}

function populateLuaInlineOwnedMembers(parsed: ParsedFile): void {
  const scopesById = new Map<ScopeId, Scope>();
  for (const scope of parsed.scopes) scopesById.set(scope.id, scope);

  const classDefByScope = new Map<ScopeId, SymbolDefinition>();
  for (const scope of parsed.scopes) {
    if (scope.kind !== 'Class') continue;
    const ownerDef =
      scope.ownedDefs.find((d) => d.type === 'Class') ??
      parsed.localDefs.find(
        (d) => d.type === 'Class' && rangesEqual(d.declarationRange, scope.range),
      );
    if (ownerDef) classDefByScope.set(scope.id, ownerDef);
  }

  for (const scope of parsed.scopes) {
    if (scope.kind === 'Class') {
      const ownerDef = classDefByScope.get(scope.id);
      if (!ownerDef) continue;
      const ownerQn = ownerDef.qualifiedName;
      for (const def of scope.ownedDefs) {
        if (def === ownerDef || def.nodeId === ownerDef.nodeId) continue;
        if (def.type !== 'Property' && def.type !== 'Method') continue;
        if (def.ownerId === undefined) {
          def.ownerId = ownerDef.nodeId;
          if (ownerQn && def.qualifiedName && !def.qualifiedName.includes('.')) {
            def.qualifiedName = `${ownerQn}.${def.qualifiedName}`;
          }
        }
      }
    } else if (scope.kind === 'Function' && scope.parent !== null) {
      const parentScope = scopesById.get(scope.parent);
      if (parentScope?.kind !== 'Class') continue;
      const ownerDef = classDefByScope.get(parentScope.id);
      if (!ownerDef) continue;
      const ownerQn = ownerDef.qualifiedName;
      for (const def of scope.ownedDefs) {
        if (def.type !== 'Method') continue;
        if (!rangesEqual(def.declarationRange, scope.range)) continue;
        if (def.ownerId === undefined) {
          def.ownerId = ownerDef.nodeId;
          if (ownerQn && def.qualifiedName && !def.qualifiedName.includes('.')) {
            def.qualifiedName = `${ownerQn}.${def.qualifiedName}`;
          }
        }
      }
    }
  }
}

function attachDetachedLuaOwnersFromSideChannel(parsed: ParsedFile): void {
  const sc = getLuaSideChannel(parsed.filePath);
  if (!sc || sc.detachedOwners.length === 0) return;

  const classByQn = new Map<string, SymbolDefinition>();
  for (const def of parsed.localDefs) {
    if (def.type === 'Class' && def.qualifiedName) {
      if (!classByQn.has(def.qualifiedName)) classByQn.set(def.qualifiedName, def);
    }
  }

  const defByPos = new Map<string, SymbolDefinition>();
  for (const def of parsed.localDefs) {
    if (def.declarationRange) {
      defByPos.set(rangePosKey(def.declarationRange), def);
    }
  }

  for (const entry of sc.detachedOwners) {
    const def = defByPos.get(entry.defPos);
    const owner = classByQn.get(entry.ownerQualifiedName);
    if (!def || !owner) continue;
    def.ownerId = owner.nodeId;
    def.qualifiedName = `${entry.ownerQualifiedName}.${entry.simpleName}`;
  }
}

export function populateLuaOwners(parsed: ParsedFile): void {
  applyLuaCaptureSideChannel(parsed);
  populateLuaInlineOwnedMembers(parsed);
  attachDetachedLuaOwnersFromSideChannel(parsed);
}

export function luaUnionMembersOf(
  spelling: string,
  context: Parameters<NonNullable<ScopeResolver['unionMembersOf']>>[1],
): UnionReceiver | undefined {
  if (!spelling.includes('|')) return undefined;
  const parts = spelling
    .split('|')
    .map((s) => s.trim().replace(/\?+$/, '').trim())
    .filter((s) => s.length > 0 && s !== 'nil');
  if (parts.length < 2) return undefined;

  const arms: SymbolDefinition[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const cls = context.classOfArm(part);
    if (!cls) return undefined;
    if (!seen.has(cls.nodeId)) {
      seen.add(cls.nodeId);
      arms.push(cls);
    }
  }
  return arms.length >= 2 ? { arms, acceptsMember: () => true } : undefined;
}

export function luaReceiverCallSite(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): { readonly name: string; readonly range: Range } | undefined {
  const filePath = scopes.scopeTree.getScope(site.inScope)?.filePath;
  if (!filePath) return undefined;
  const sc = getLuaSideChannel(filePath);
  if (!sc || sc.chainedProducers.length === 0) return undefined;
  const key = selectedCallKey(filePath, site.atRange);
  const hit = sc.chainedProducers.find((p) => p.outerKey === key);
  return hit ? { name: hit.producerName, range: hit.producerRange } : undefined;
}

export function luaResolveReceiverMember(
  ownerDef: SymbolDefinition,
  memberName: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  if (site.kind !== 'read' || !ownerDef.qualifiedName) return undefined;
  const chain = [ownerDef.nodeId, ...scopes.methodDispatch.mroFor(ownerDef.nodeId)];
  for (const id of chain) {
    if (
      model.methods.lookupAllByOwner(id, memberName).length > 0 ||
      model.fields.lookupFieldByOwner(id, memberName) !== undefined
    ) {
      return undefined;
    }
  }
  let picked: SymbolDefinition | undefined;
  for (const id of scopes.qualifiedNames.get(`${ownerDef.qualifiedName}.${memberName}`) ?? []) {
    const def = scopes.defs.get(id);
    if (def === undefined || def.type !== 'Class' || def.filePath !== ownerDef.filePath) continue;
    if (picked !== undefined && picked.nodeId !== def.nodeId) return undefined;
    picked = def;
  }
  return picked ? { kind: 'resolved', definition: picked } : undefined;
}
