import type { ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findEnclosingClassDef } from '../../scope-resolution/scope/walkers.js';
import { conversionType } from './conversion-type.js';
import { csharpArraySuffix, renderCsharpHeritageType } from './heritage-type-shape.js';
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

/** Look up a scalar with its use-site imports and type parameter shadows. */
export function frameworkArgumentType(
  type: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
) {
  if (isCsharpReservedTypeKeyword(type)) return type;
  if (!type || type.includes('<') || type.includes('[') || type.endsWith('?')) return undefined;
  const path = scopes.scopeTree.getScope(scope)?.filePath;
  return path ? invocationTypeNames(scopes)?.frameworkScalarAt(type, path, scope) : undefined;
}

/** A qualified primitive can be shadowed by a source type or namespace. */
export function arrayTypeName(
  type: string,
  scope?: ScopeId,
  scopes?: ScopeResolutionIndexes,
): string {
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

function isStringInterface(type: string, scope: ScopeId, scopes: ScopeResolutionIndexes): boolean {
  const owner = findEnclosingClassDef(scope, scopes);
  return (
    !!owner &&
    invocationTypeNames(scopes)?.isFrameworkStringInterface(owner, type.replace(/\?$/u, '')) ===
      true
  );
}

function predefinedElementFit(from: string, to: string, ctx?: TypeContext): Fit {
  if (from === to || (from === 'string' && to === 'object')) return 'yes';
  const target = to.replace(/\?$/u, '');
  if (isCsharpReservedTypeKeyword(target)) return 'no';
  // A named declaration rules out an alias of the primitive. An
  // unresolved spelling might still be that same element type.
  if (!ctx) return 'unknown';
  if (isStringInterface(target, ctx.declaration, ctx.scopes))
    return from === 'string' ? 'yes' : 'no';
  return conversionType(ctx.declaration, target, ctx.scopes, false) ? 'no' : 'unknown';
}

function elementDeclaration(type: string, scope: ScopeId, scopes: ScopeResolutionIndexes) {
  const name = type.replace(/\?$/u, '');
  if (name.includes('<')) {
    const path = scopes.scopeTree.getScope(scope)?.filePath;
    const parts = path && invocationTypeNames(scopes)?.constructedPartsAt(path, scope, name);
    if (parts?.length === 1) return parts[0];
  }
  return conversionType(scope, name, scopes, false);
}

/** Compare closed types in their own scopes. The same spelling can bind to
 * different declarations, and the same declaration can have different arguments. */
function elementIdentity(type: string, scope: ScopeId, scopes: ScopeResolutionIndexes) {
  const path = scopes.scopeTree.getScope(scope)?.filePath;
  const names = invocationTypeNames(scopes);
  if (!path || !names) return;
  return renderCsharpHeritageType(type, (name, arity, argumentList = '') => {
    if (names.typeParameterAt(path, scope, name)) return;
    const keyword = !arity && frameworkArgumentType(name, scope, scopes);
    if (keyword) return { name: keyword, reference: keyword === 'object' || keyword === 'string' };
    const parts = names.lookupAt(path, scope, name + argumentList);
    if (parts?.length !== 1 || (parts[0].typeParameters?.length ?? 0) !== arity) return;
    return { name: parts[0].nodeId, reference: referenceElement(parts[0], scopes) };
  });
}

function constructedElementFit(
  from: string,
  to: string,
  actual: SymbolDefinition,
  ctx: TypeContext,
): Fit {
  if (!actual.typeParameters?.length) return from.endsWith('?') === to.endsWith('?') ? 'yes' : 'no';
  const source = elementIdentity(from, ctx.caller, ctx.scopes);
  const target = elementIdentity(to, ctx.declaration, ctx.scopes);
  if (!source || !target) return 'unknown';
  if (source === target) return 'yes';
  // An interface or delegate may admit a variance conversion.
  return actual.type === 'Interface' || actual.type === 'Delegate' ? 'unknown' : 'no';
}

/** Identity and standard reference conversions, also used for array covariance.
 * Boxing and user-defined conversions do not convert the enclosing array. */
export function elementFit(from: string, to: string, ctx?: TypeContext): Fit {
  // Nullable reference annotations are erased; a nullable value element is
  // a distinct type and still cannot be boxed through array covariance.
  from = arrayElementIdentity(from, ctx?.caller, ctx?.scopes);
  to = arrayElementIdentity(to, ctx?.declaration, ctx?.scopes);
  if (isCsharpReservedTypeKeyword(from.replace(/\?$/u, '')))
    return predefinedElementFit(from, to, ctx);
  if (!ctx) return 'unknown';
  if (to === 'object' && isStringInterface(from, ctx.caller, ctx.scopes)) return 'yes';
  // Resolve the underlying declaration, but keep the nullable value wrapper
  // for identity. Array elements do not undergo lifting or unwrapping.
  const actual = elementDeclaration(from, ctx.caller, ctx.scopes);
  if (!actual) return 'unknown';
  if (to === 'object') return referenceElement(actual, ctx.scopes) ? 'yes' : 'no';
  if (isCsharpReservedTypeKeyword(to.replace(/\?$/u, ''))) return 'no';
  const formal = elementDeclaration(to, ctx.declaration, ctx.scopes);
  if (!formal) return 'unknown';
  if (actual.nodeId === formal.nodeId) return constructedElementFit(from, to, actual, ctx);
  if (!referenceElement(actual, ctx.scopes) || !referenceElement(formal, ctx.scopes)) return 'no';
  // The MRO alone does not establish the arguments of a constructed base.
  if (formal.typeParameters?.length) return 'unknown';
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

/** Even rectangular arrays inherit the non-generic interfaces of System.Array. */
export function arrayCollectionType(to: string, scope: ScopeId, scopes: ScopeResolutionIndexes) {
  const owner = findEnclosingClassDef(scope, scopes);
  return owner && invocationTypeNames(scopes)?.arrayCollection(owner, to.replace(/\?$/u, ''));
}

function arraySupertypeFit(
  actual: NonNullable<ReturnType<typeof csharpArraySuffix>>,
  to: string,
  ctx?: TypeContext,
): Fit | undefined {
  const scalar = arrayTypeName(to, ctx?.declaration, ctx?.scopes).replace(/\?$/u, '');
  if (isCsharpReservedTypeKeyword(scalar)) return scalar === 'object' ? 'yes' : 'no';
  if (!ctx) return undefined;
  const target = interfaceElement(to, ctx.declaration, ctx.scopes);
  if (!target) {
    if (arrayCollectionType(to, ctx.declaration, ctx.scopes)) return 'yes';
    return arrayBaseRank(to, ctx.declaration, ctx.scopes) === undefined ? undefined : 'yes';
  }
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
