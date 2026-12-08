import type { NameClaimResult, ScopeId, SourcePosition, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { bindsTypeParameter, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';

import { goStructure, type GoStructure, type GoTypeSite } from './index-structure.js';

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
export const GO_INDEX_SCALAR =
  /^(?:bool|string|byte|rune|u?int(?:8|16|32|64)?|uintptr|float(?:32|64)|complex(?:64|128))$/;
const GO_TYPE_NAME = /^[\p{L}_][\p{L}\p{Nd}_]*$/u;

interface GoScalar {
  readonly kind: 'scalar';
  /** Untyped constants and sequence indices use the underlying type. */
  readonly base: string;
  /** Assignment from a typed operand requires the same defined type. */
  readonly identity: string;
}

export type GoIndexType = GoScalar | GoStructure;

function predeclaredScalar(name: string, identity?: string): GoScalar | undefined {
  if (!GO_INDEX_SCALAR.test(name)) return undefined;
  let base = name;
  if (name === 'byte') base = 'uint8';
  if (name === 'rune') base = 'int32';
  return { kind: 'scalar', base, identity: identity ?? base };
}

function predeclaredIndexType(name: string, identity?: string): GoIndexType | undefined {
  if (name === 'any') return { kind: 'interface', identity };
  if (name === 'error') return { kind: 'interface', needsMethod: true, identity: identity ?? name };
  return predeclaredScalar(name, identity);
}

/** A local typedef and a package typedef can have the same graph name. */
export function goTypeDeclarationKey(def: SymbolDefinition): string {
  const at = def.nameRange;
  return at === undefined ? def.nodeId : `${def.nodeId}@${at.startLine}:${at.startCol}`;
}

function visibleAt(def: SymbolDefinition, position?: SourcePosition): boolean {
  const at = def.nameRange;
  if (!position || !at) return true;
  return (
    at.startLine < position.startLine ||
    (at.startLine === position.startLine && at.startCol <= position.startCol)
  );
}

type GoNameSelection = 'predeclared' | { def: SymbolDefinition; scope: ScopeId };

function visibleGoDeclaration(
  claim: NameClaimResult,
  position: SourcePosition | undefined,
  indexes: ScopeResolutionIndexes,
): GoNameSelection | 'before-declaration' | undefined {
  const { scope, bindings } = claim;
  if (scope === undefined || bindings.length === 0) return undefined;
  // A block type begins at its name. Function type parameters bind throughout the signature.
  const candidates =
    scope.kind === 'Block' ? bindings.filter(({ def }) => visibleAt(def, position)) : bindings;
  if (candidates.length === 0) return 'before-declaration';
  const def = candidates[0].def;
  const key = goTypeDeclarationKey(def);
  if (candidates.some((ref) => goTypeDeclarationKey(ref.def) !== key)) return undefined;
  const host =
    def.filePath === scope.filePath ? scope.id : indexes.moduleScopes.byFilePath.get(def.filePath);
  return host === undefined ? undefined : { def, scope: host };
}

function selectGoName(
  name: string,
  site: GoTypeSite,
  indexes: ScopeResolutionIndexes,
  purpose: 'type' | 'value',
): GoNameSelection | undefined {
  let scope: ScopeId | null = site.scope;
  while (scope !== null) {
    if (bindsTypeParameter(scope, name, indexes)) return undefined;
    const claim = lookupNameClaim(scope, name, indexes, {
      purpose,
      position: site.position,
    });
    if (claim.status === 'absent')
      return claim.typeBinding === undefined ? 'predeclared' : undefined;
    const selected = visibleGoDeclaration(claim, site.position, indexes);
    if (selected !== 'before-declaration') return selected;
    scope = claim.scope?.parent ?? null;
  }
  return 'predeclared';
}

function resolveGoIndexType(
  name: string,
  site: GoTypeSite,
  indexes: ScopeResolutionIndexes,
): GoIndexType | undefined {
  const seen = new Set<string>();
  let identity: string | undefined;
  while (GO_TYPE_NAME.test(name)) {
    const selected = selectGoName(name, site, indexes, 'type');
    if (selected === 'predeclared') return predeclaredIndexType(name, identity);
    if (selected === undefined) return undefined;
    const { def, scope } = selected;
    if (def.type === 'Struct')
      return { kind: 'struct', identity: identity ?? goTypeDeclarationKey(def) };
    if (!def.declaredType || !['Typedef', 'TypeAlias', 'Interface'].includes(def.type))
      return undefined;
    const key = goTypeDeclarationKey(def);
    if (seen.has(key)) return undefined;
    seen.add(key);
    if (def.type === 'Typedef') identity ??= key;
    name = def.declaredType;
    site = { scope, position: def.nameRange };
  }
  return goStructure(name, site, identity);
}

export function goIndexType(
  name: string,
  via: IndexRoute,
  role: 'key' | 'operand',
): GoIndexType | undefined {
  const ctx = via.declarationContext;
  if (ctx === undefined)
    return via.hasDeclaration?.(name)
      ? undefined
      : (predeclaredIndexType(name) ?? goStructure(name));
  const binding = role === 'operand' ? ctx.operandBinding : undefined;
  const site = binding ? { scope: binding.declaredAtScope, position: binding.lookupPosition } : ctx;
  return resolveGoIndexType(name, site, ctx.indexes);
}

export function goElementType(shape: GoStructure, via: IndexRoute): GoIndexType | undefined {
  if (!shape.element) return undefined;
  if (!shape.site || !via.declarationContext)
    return predeclaredIndexType(shape.element) ?? goStructure(shape.element);
  return resolveGoIndexType(shape.element, shape.site, via.declarationContext.indexes);
}

/** Include methods promoted from embedded interfaces in the declaring scope. */
export function goInterfaceNeedsMethod(key: GoStructure, via: IndexRoute): boolean {
  const pending = [key];
  const seen = new Set<string>();
  // The list grows while it is read: an embedded interface is visited after the ones before it.
  for (const next of pending) {
    if (next.needsMethod) return true;
    for (const element of next.embedded ?? []) {
      const marker = `${next.site?.scope}:${next.site?.position?.startLine}:${next.site?.position?.startCol}:${element}`;
      if (seen.has(marker)) continue;
      seen.add(marker);
      const base = goElementType({ ...next, element }, via);
      if (base?.kind === 'interface') pending.push(base);
    }
  }
  return false;
}

/** true, false and nil can be redeclared; only a name visible at the subscript changes the literal. */
export function shadowsGoIndexValue(name: string, via: IndexRoute): boolean {
  const ctx = via.declarationContext;
  if (!ctx) return via.hasDeclaration?.(name) ?? false;
  const site = { scope: ctx.useSite.inScope, position: ctx.useSite.atRange };
  return selectGoName(name, site, ctx.indexes, 'value') !== 'predeclared';
}
