import type { ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findClassBindingInScope } from '../../scope-resolution/scope/walkers.js';
import { csharpArraySuffix } from './heritage-type-shape.js';
import { isCsharpReservedTypeKeyword } from './identifiers.js';
import { valueTypeOf } from './extension-facts.js';
import type { Fit } from './extension-applicability.js';

interface TypeContext {
  caller: ScopeId;
  declaration: ScopeId;
  scopes: ScopeResolutionIndexes;
}

function referenceElement(def: SymbolDefinition, scopes: ScopeResolutionIndexes): boolean {
  return (
    def.type === 'Class' ||
    def.type === 'Interface' ||
    (def.type === 'Record' && valueTypeOf(def, scopes) === undefined)
  );
}

function arrayElementIdentity(
  type: string,
  scope?: ScopeId,
  scopes?: ScopeResolutionIndexes,
): string {
  if (!type.endsWith('?')) return type;
  const name = type.slice(0, -1);
  if (name === 'object' || name === 'string') return name;
  if (!scope || !scopes || isCsharpReservedTypeKeyword(name)) return type;
  const definition = findClassBindingInScope(scope, name, scopes, undefined, {
    uniqueQualifiedNameFallback: false,
  });
  return definition && referenceElement(definition, scopes) ? name : type;
}

/** Array covariance uses reference conversion between elements. Boxing and
 * user-defined element conversions do not convert the enclosing array. */
function elementFit(from: string, to: string, ctx?: TypeContext): Fit {
  // Nullable reference annotations are erased; a nullable value element is
  // a distinct type and still cannot be boxed through array covariance.
  from = arrayElementIdentity(from, ctx?.caller, ctx?.scopes);
  to = arrayElementIdentity(to, ctx?.declaration, ctx?.scopes);
  if (isCsharpReservedTypeKeyword(from.replace(/\?$/u, ''))) {
    if (from === to || (from === 'string' && to === 'object')) return 'yes';
    return isCsharpReservedTypeKeyword(to.replace(/\?$/u, '')) ? 'no' : 'unknown';
  }
  if (!ctx) return 'unknown';
  const opts = { uniqueQualifiedNameFallback: false };
  const actual = findClassBindingInScope(ctx.caller, from, ctx.scopes, undefined, opts);
  if (!actual) return 'unknown';
  if (to === 'object') return referenceElement(actual, ctx.scopes) ? 'yes' : 'no';
  const formal = findClassBindingInScope(ctx.declaration, to, ctx.scopes, undefined, opts);
  if (!formal) return 'unknown';
  if (actual.nodeId === formal.nodeId) return 'yes';
  if (!referenceElement(actual, ctx.scopes)) return 'no';
  return ctx.scopes.methodDispatch.mroFor(actual.nodeId).includes(formal.nodeId)
    ? 'yes'
    : 'unknown';
}

export function arrayConversion(from: string, to: string, ctx?: TypeContext): Fit | undefined {
  const actual = csharpArraySuffix(from);
  if (!actual) return undefined;
  if (to === 'object' || to === 'object?') return 'yes';
  const formal = csharpArraySuffix(to);
  if (!formal) return undefined;
  for (const [i, rank] of formal.ranks.entries()) {
    if (actual.ranks[i] !== rank) return 'no';
  }
  if (actual.ranks.length > formal.ranks.length) {
    return formal.element === 'object' || formal.element === 'object?' ? 'yes' : 'unknown';
  }
  return elementFit(actual.element, formal.element, ctx);
}
