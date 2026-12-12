import type { ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findEnclosingClassDef } from '../../scope-resolution/scope/walkers.js';
import { conversionType } from './conversion-type.js';
import { csharpArraySuffix } from './heritage-type-shape.js';
import { isCsharpReservedTypeKeyword } from './identifiers.js';
import { invocationTypeNames, valueTypeOf } from './extension-facts.js';
import type { Fit } from './extension-applicability.js';

interface TypeContext {
  caller: ScopeId;
  declaration: ScopeId;
  scopes: ScopeResolutionIndexes;
}

function referenceElement(def: SymbolDefinition, scopes: ScopeResolutionIndexes): boolean {
  return (
    def.type === 'Class' ||
    def.type === 'Delegate' ||
    def.type === 'Interface' ||
    (def.type === 'Record' && valueTypeOf(def, scopes) === undefined)
  );
}

/** A qualified primitive can be shadowed by a source type or namespace. */
function arrayTypeName(type: string, scope?: ScopeId, scopes?: ScopeResolutionIndexes): string {
  const name = type.replace(/\?$/u, '');
  if (!scope || !scopes || !name.includes('.')) return type;
  const owner = findEnclosingClassDef(scope, scopes);
  const keyword = owner && invocationTypeNames(scopes)?.frameworkKeyword(owner, name);
  return keyword ? keyword + type.slice(name.length) : type;
}

function arrayElementIdentity(
  type: string,
  scope?: ScopeId,
  scopes?: ScopeResolutionIndexes,
): string {
  type = arrayTypeName(type, scope, scopes);
  if (!type.endsWith('?')) return type;
  const name = type.slice(0, -1);
  if (name === 'object' || name === 'string') return name;
  if (!scope || !scopes || isCsharpReservedTypeKeyword(name)) return type;
  const definition = conversionType(scope, name, scopes, false);
  return definition && referenceElement(definition, scopes) ? name : type;
}

function predefinedElementFit(from: string, to: string, ctx?: TypeContext): Fit {
  if (from === to || (from === 'string' && to === 'object')) return 'yes';
  const target = to.replace(/\?$/u, '');
  if (isCsharpReservedTypeKeyword(target)) return 'no';
  // A named declaration rules out an alias of the primitive. An
  // unresolved spelling might still be that same element type.
  if (!ctx) return 'unknown';
  return conversionType(ctx.declaration, target, ctx.scopes, false) ? 'no' : 'unknown';
}

/** Array covariance uses reference conversion between elements. Boxing and
 * user-defined element conversions do not convert the enclosing array. */
function elementFit(from: string, to: string, ctx?: TypeContext): Fit {
  // Nullable reference annotations are erased; a nullable value element is
  // a distinct type and still cannot be boxed through array covariance.
  from = arrayElementIdentity(from, ctx?.caller, ctx?.scopes);
  to = arrayElementIdentity(to, ctx?.declaration, ctx?.scopes);
  if (isCsharpReservedTypeKeyword(from.replace(/\?$/u, '')))
    return predefinedElementFit(from, to, ctx);
  if (!ctx) return 'unknown';
  // Resolve the underlying declaration, but keep the nullable value wrapper
  // for identity. Array elements do not undergo lifting or unwrapping.
  const actual = conversionType(ctx.caller, from.replace(/\?$/u, ''), ctx.scopes, false);
  if (!actual) return 'unknown';
  if (to === 'object') return referenceElement(actual, ctx.scopes) ? 'yes' : 'no';
  const formal = conversionType(ctx.declaration, to.replace(/\?$/u, ''), ctx.scopes, false);
  if (!formal) return 'unknown';
  if (actual.nodeId === formal.nodeId)
    return from.endsWith('?') === to.endsWith('?') ? 'yes' : 'no';
  if (!referenceElement(actual, ctx.scopes) || !referenceElement(formal, ctx.scopes)) return 'no';
  return ctx.scopes.methodDispatch.mroFor(actual.nodeId).includes(formal.nodeId)
    ? 'yes'
    : 'unknown';
}

/** A vector converts to the framework's generic collection interfaces by
 * identity or reference conversion of the element, including IList<T>.
 * A source interface with the same name does not get this conversion. */
function interfaceElement(type: string, scope: ScopeId, scopes: ScopeResolutionIndexes) {
  const target = type.replace(/\?$/u, '');
  const open = target.indexOf('<');
  if (open <= 0 || !target.endsWith('>')) return;
  const owner = findEnclosingClassDef(scope, scopes);
  if (!owner || !invocationTypeNames(scopes)?.isArrayInterface(owner, target)) return;
  return target.slice(open + 1, -1).trim();
}

/** A typed array has a better conversion to System.Array than to object. */
export function arrayBaseRank(
  to: string,
  scope?: ScopeId,
  scopes?: ScopeResolutionIndexes,
): number | undefined {
  const target = arrayTypeName(to, scope, scopes).replace(/\?$/u, '');
  if (target === 'object') return 2;
  if (!scope || !scopes) return undefined;
  const owner = findEnclosingClassDef(scope, scopes);
  return owner && invocationTypeNames(scopes)?.isFrameworkArray(owner, target) ? 1 : undefined;
}

function arraySupertypeFit(
  actual: NonNullable<ReturnType<typeof csharpArraySuffix>>,
  to: string,
  ctx?: TypeContext,
): Fit | undefined {
  if (!ctx) return arrayBaseRank(to) === undefined ? undefined : 'yes';
  const target = interfaceElement(to, ctx.declaration, ctx.scopes);
  if (!target)
    return arrayBaseRank(to, ctx.declaration, ctx.scopes) === undefined ? undefined : 'yes';
  if (actual.ranks[0] !== '[]') return 'no';
  if (actual.ranks.length === 1) return elementFit(actual.element, target, ctx);
  const inner = actual.element + actual.ranks.slice(1).join('');
  return arrayConversion(inner, target, ctx) ?? 'unknown';
}

export function arrayConversion(from: string, to: string, ctx?: TypeContext): Fit | undefined {
  const actual = csharpArraySuffix(from);
  if (!actual) return undefined;
  const formal = csharpArraySuffix(to);
  if (!formal) return arraySupertypeFit(actual, to, ctx);
  for (const [i, rank] of formal.ranks.entries()) {
    if (actual.ranks[i] !== rank) return 'no';
  }
  if (actual.ranks.length > formal.ranks.length) {
    // After matching the outer ranks, the remaining element is itself an array.
    // Apply its normal reference conversions, including generic vector interfaces.
    const inner = { element: actual.element, ranks: actual.ranks.slice(formal.ranks.length) };
    return arraySupertypeFit(inner, formal.element, ctx) ?? 'unknown';
  }
  return elementFit(actual.element, formal.element, ctx);
}
