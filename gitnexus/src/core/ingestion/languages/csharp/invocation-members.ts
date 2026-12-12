import {
  makeScopeId,
  type ReferenceSite,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import { findEnclosingClassDef } from '../../scope-resolution/scope/walkers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import {
  hasImplicitConstruction,
  invocationFacts,
  invocationTypeArguments,
  invocationTypeNames,
  scalarMemberOf,
  type ExtensionArgument,
  type ExtensionParameter,
} from './extension-facts.js';
import {
  canonicalName,
  isCsharpNativeInteger,
  isCsharpReservedTypeKeyword,
} from './identifiers.js';
import { csharpArityCompatibility } from './arity.js';
import { invocationHierarchy, type InvocationHierarchy } from './invocation-hierarchy.js';
import { literalRulesOut, matchExtensionArguments, type Fit } from './extension-applicability.js';

interface Lookup {
  site: ReferenceSite;
  scopes: ScopeResolutionIndexes;
  model: SemanticModel;
  hierarchy: InvocationHierarchy;
  onlyEvents: boolean;
  args: readonly ExtensionArgument[];
  acceptsMethod: (def: SymbolDefinition) => boolean;
}

type AccessContext = Pick<Lookup, 'site' | 'scopes' | 'hierarchy'>;

type Decision = ReceiverMemberResolution | 'method-group' | undefined;

function refusal(
  kind: 'inapplicable' | 'unknown',
  detail: string,
  member: SymbolDefinition,
): ReceiverMemberResolution {
  return {
    kind,
    detail,
    candidateIds: [member.nodeId],
    candidateSetComplete: kind === 'inapplicable',
  };
}

export function declaringScope(owner: SymbolDefinition): ScopeId | undefined {
  return (
    owner.declarationRange &&
    makeScopeId({ filePath: owner.filePath, range: owner.declarationRange, kind: 'Class' })
  );
}

function withinOwner(owner: SymbolDefinition, ctx: AccessContext): boolean {
  const parts = invocationTypeNames(ctx.scopes)?.parts(owner);
  if (!parts) return false;
  const lexical = new Set([
    ctx.site.inScope,
    ...ctx.scopes.scopeTree.getAncestors(ctx.site.inScope),
  ]);
  return parts.some((part) => {
    const id = declaringScope(part);
    return id !== undefined && lexical.has(id);
  });
}

function protectedAccess(owner: SymbolDefinition, ctx: AccessContext): boolean {
  const caller = findEnclosingClassDef(ctx.site.inScope, ctx.scopes);
  if (!caller || (owner.type === 'Interface' && caller.type !== 'Interface')) return false;
  const derived = invocationHierarchy(caller, ctx.scopes);
  return derived.owners.has(owner.nodeId) && ctx.hierarchy.owners.has(caller.nodeId);
}

function acceptsConstructorArity(
  parameters: readonly ExtensionParameter[],
  count: number,
): boolean {
  const minimum = parameters.filter((p) => !p.optional && !p.variadic).length;
  return count >= minimum && (count <= parameters.length || parameters.some((p) => p.variadic));
}

/** Bare type lookup can select the part in the caller's file, even when
 * the instance constructor is declared on a different part. */
export const resolveCsharpConstruction: NonNullable<ScopeResolver['resolveConstructorCall']> = (
  owner,
  constructors,
  site,
  scopes,
  model,
) => {
  const count = site.arity;
  if (count === undefined) return undefined;
  if (hasImplicitConstruction(owner, scopes)) {
    if (!count) return { kind: 'resolved', definition: owner };
    if (constructors.length && owner.type !== 'Class') return undefined;
    return refusal('inapplicable', 'csharp-implicit-constructor-arity', owner);
  }
  if (owner.type !== 'Class' || !invocationFacts(owner, scopes)?.partial) return undefined;
  const parts = invocationTypeNames(scopes)?.parts(owner);
  if (
    !parts?.length ||
    !parts.every((part) => part.type === 'Class' && invocationFacts(part, scopes)?.partial)
  )
    return undefined;
  if (parts.some((part) => invocationFacts(part, scopes)?.abstract))
    return refusal('inapplicable', 'csharp-abstract-construction', owner);
  const candidates = parts
    .flatMap((part) =>
      model.methods.lookupAllByOwner(
        part.nodeId,
        part.qualifiedName?.split('.').at(-1) ?? site.name,
      ),
    )
    .filter((def) => def.type === 'Constructor');
  if (!candidates.length) return undefined;
  const ctx = { site, scopes, hierarchy: invocationHierarchy(owner, scopes) };
  const applicable = candidates.filter((def) => {
    const facts = invocationFacts(def, scopes);
    return (
      !facts?.static &&
      facts?.parameters &&
      acceptsConstructorArity(facts.parameters, count) &&
      visibleFrom(facts.visibility, owner, ctx)
    );
  });
  if (applicable.length === 1) return { kind: 'resolved', definition: applicable[0]! };
  return refusal('unknown', 'csharp-partial-constructor', owner);
};

function accessible(
  member: SymbolDefinition,
  owner: SymbolDefinition,
  ctx: Lookup,
): boolean | undefined {
  const facts = invocationFacts(member, ctx.scopes);
  if (facts?.explicitInterface) return false;
  const visibility = facts?.visibility;
  return visibleFrom(visibility, owner, ctx);
}

export function visibleFrom(
  visibility: string | undefined,
  owner: SymbolDefinition,
  ctx: AccessContext,
): boolean | undefined {
  if (!visibility || visibility === 'public') return true;
  if (withinOwner(owner, ctx)) return true;
  if (visibility === 'private') return false;
  const family = visibility.includes('protected') && protectedAccess(owner, ctx);
  if (visibility === 'protected') return family;
  const file = ctx.scopes.scopeTree.getScope(ctx.site.inScope)?.filePath;
  const same = file
    ? invocationTypeNames(ctx.scopes)?.sameAssembly(owner.filePath, file)
    : undefined;
  if (visibility === 'protected internal') return family || same;
  if (visibility === 'private protected') return family && same;
  return same;
}

function systemDelegate(type: string, owner: SymbolDefinition, scopes: ScopeResolutionIndexes) {
  const name = type
    .split('<', 1)[0]
    .replaceAll(/\s+/gu, '')
    .replace(/^global::System\./u, 'System.');
  const simple = name.split('.').at(-1);
  if (simple !== 'Action' && simple !== 'Func') return undefined;
  if (name !== 'System.' + simple) {
    if (name !== simple) return undefined;
    const scope = declaringScope(owner);
    if (
      !scope ||
      !scopes.scopeTree
        .getAncestors(scope)
        .some((id) => scopes.accessibleNamespacesByScope.get(id)?.includes('System'))
    )
      return undefined;
  }
  const args = typeApplicationArguments(type) ?? [];
  if (simple === 'Func' && !args.length) return undefined;
  const inputs = simple === 'Func' ? args.slice(0, -1) : args;
  if (inputs.length > 16) return undefined;
  const singleName = simple === 'Action' ? 'obj' : 'arg';
  return inputs.map((type, i) => ({
    type,
    name: inputs.length === 1 ? singleName : 'arg' + (i + 1),
    variadic: false,
    optional: false,
  }));
}

/** False denotes a proven non-invocable type. An absent signature leaves lookup undecided. */
function memberParameters(
  field: SymbolDefinition,
  owner: SymbolDefinition,
  type: string,
  scopes: ScopeResolutionIndexes,
): readonly ExtensionParameter[] | false | undefined {
  if (isCsharpReservedTypeKeyword(type) || scalarMemberOf(field, scopes)) return false;
  const declarations = invocationTypeNames(scopes)?.lookup(owner, type);
  const delegate = declarations?.[0];
  if (delegate)
    return delegate.type === 'Delegate' ? invocationFacts(delegate, scopes)?.parameters : false;
  return systemDelegate(type, owner, scopes);
}

function fieldInvocation(field: SymbolDefinition, owner: SymbolDefinition, ctx: Lookup): Decision {
  const facts = invocationFacts(field, ctx.scopes);
  if (!facts?.type) return refusal('unknown', 'csharp-member-type-unknown', field);
  const params =
    facts.pointer ?? memberParameters(field, owner, facts.type.replace(/\?$/u, ''), ctx.scopes);
  if (params === false) return undefined;
  if (!params && !facts.event) return refusal('unknown', 'csharp-member-type-unknown', field);
  if (facts.static) return refusal('inapplicable', 'csharp-static-member-through-instance', field);
  if (facts.event && (facts.event === 'custom' || !withinOwner(owner, ctx)))
    return refusal('inapplicable', 'csharp-event-invocation', field);
  const readable = facts.getter !== null && visibleFrom(facts.getter, owner, ctx);
  if (!readable)
    return refusal(
      readable === false ? 'inapplicable' : 'unknown',
      'csharp-property-getter',
      field,
    );
  return invokeDelegate(field, owner, ctx, params);
}

function invokeDelegate(
  field: SymbolDefinition,
  owner: SymbolDefinition,
  ctx: Lookup,
  params?: readonly ExtensionParameter[],
): ReceiverMemberResolution {
  if (!params) return refusal('unknown', 'csharp-delegate-arguments', field);
  const fit = matchExtensionArguments(ctx.args, params, {
    caller: ctx.site.inScope,
    declaration: declaringScope(owner) ?? ctx.site.inScope,
    scopes: ctx.scopes,
  }).fit;
  if (fit !== 'yes')
    return refusal(fit === 'no' ? 'inapplicable' : 'unknown', 'csharp-delegate-arguments', field);
  return { kind: 'resolved', definition: field };
}

function fieldsAtLevel(parts: readonly SymbolDefinition[], ctx: Lookup): Decision {
  for (const part of parts) {
    for (const field of ctx.model.fields.lookupAllByOwner(part.nodeId, ctx.site.name)) {
      const access = accessible(field, part, ctx);
      if (access === undefined) return refusal('unknown', 'csharp-member-accessibility', field);
      const decision = access && fieldInvocation(field, part, ctx);
      if (decision) return decision;
    }
  }
  return undefined;
}

function contextualTypeParts(
  owner: SymbolDefinition,
  name: string,
  scopes: ScopeResolutionIndexes,
) {
  const names = invocationTypeNames(scopes);
  if (!names || names.typeParameter(owner, name)) return null;
  const hierarchy = invocationHierarchy(owner, scopes);
  for (const [depth, parts] of hierarchy.levels.entries()) {
    const nested = parts.flatMap((part) => names.nested(part, name) ?? []);
    if (!nested.length) continue;
    if (depth && nested.some((type) => invocationFacts(type, scopes)?.visibility !== 'public'))
      return null;
    return nested;
  }
  return hierarchy.incomplete ? null : names.lookup(owner, name);
}

function nativeInputFit(
  parts: readonly SymbolDefinition[],
  actual: string,
  scopes: ScopeResolutionIndexes,
): Fit {
  if (
    !parts.every(
      (type) => type.type === 'Class' || type.type === 'Struct' || type.type === 'Record',
    )
  )
    return 'unknown';
  const declarations = new Map(parts.map((type) => [type.nodeId, invocationFacts(type, scopes)]));
  const evidence = [...declarations.values()];
  if (evidence.length > 1 && evidence.some((facts) => !facts?.partial)) return 'unknown';
  const conversions = evidence.map((facts) => facts?.implicitNativeInputs);
  if (conversions.some((types) => !types)) return 'unknown';
  const inputs = new Set(conversions.flat());
  if (inputs.has(actual)) return 'yes';
  return inputs.size ? 'unknown' : 'no';
}

/** Resolve each native spelling at the declaration before ordinary argument-slot matching. */
function builtinNativeParameters(
  method: SymbolDefinition,
  params: readonly ExtensionParameter[],
  owner: SymbolDefinition,
  ctx: Lookup,
): ExtensionParameter[] | undefined {
  const resolved: ExtensionParameter[] = [];
  for (const param of params) {
    const name = param.type.replace(/\?$/u, '');
    if (!isCsharpNativeInteger(name)) {
      resolved.push(param);
      continue;
    }
    if (method.typeParameters?.some((p) => canonicalName(p.name) === name)) return undefined;
    const parts = contextualTypeParts(owner, name, ctx.scopes);
    if (parts === null || parts?.length) return undefined;
    const keyword = invocationTypeNames(ctx.scopes)?.predefinedKeyword(owner, name);
    if (!keyword) return undefined;
    resolved.push({ ...param, type: keyword + param.type.slice(name.length) });
  }
  return resolved;
}

/** A shadowed native spelling leaves only that parameter uncertain. Map
 * names as usual so any independently incompatible slot rules out the method. */
function multipleNativeFit(
  method: SymbolDefinition,
  params: readonly ExtensionParameter[],
  part: SymbolDefinition,
  ctx: Lookup,
): Fit {
  const resolved = builtinNativeParameters(method, params, part, ctx);
  const { fit } = matchExtensionArguments(ctx.args, resolved ?? params, {
    caller: ctx.site.inScope,
    declaration: declaringScope(part) ?? ctx.site.inScope,
    scopes: ctx.scopes,
    unresolvedNative: !resolved,
  });
  return resolved || fit === 'no' ? fit : 'unknown';
}

function contextualNativeFit(
  method: SymbolDefinition,
  params: readonly ExtensionParameter[],
  part: SymbolDefinition,
  ctx: Lookup,
): Fit | undefined {
  if (!params.some((p) => isCsharpNativeInteger(p.type.replace(/\?$/u, '')))) return undefined;
  if (
    ctx.site.arity !== undefined &&
    csharpArityCompatibility(method, { arity: ctx.site.arity }) === 'incompatible'
  )
    return 'no';
  if (params.length > 1) return multipleNativeFit(method, params, part, ctx);
  const param = params[0];
  const arg = ctx.args[0];
  if (params.length !== 1 || ctx.args.length !== 1 || !isCsharpReservedTypeKeyword(arg.type))
    return 'unknown';
  const name = param.type.replace(/\?$/u, '');
  if (param.mode || arg.mode || param.variadic || !isCsharpNativeInteger(name)) return 'unknown';
  if (method.typeParameters?.some((p) => canonicalName(p.name) === name)) return 'unknown';
  if (arg.name && arg.name !== param.name) return 'no';
  const parts = contextualTypeParts(part, name, ctx.scopes);
  if (parts === null) return 'unknown';
  if (parts?.length) return nativeInputFit(parts, arg.type, ctx.scopes);
  const keyword = invocationTypeNames(ctx.scopes)?.predefinedKeyword(part, name);
  if (!keyword) return 'unknown';
  const type = keyword + param.type.slice(name.length);
  return matchExtensionArguments(ctx.args, [{ ...param, type }], {
    caller: ctx.site.inScope,
    declaration: declaringScope(part) ?? ctx.site.inScope,
    scopes: ctx.scopes,
  }).fit;
}

function methodFit(method: SymbolDefinition, part: SymbolDefinition, ctx: Lookup): Fit {
  const params = invocationFacts(method, ctx.scopes)?.parameters;
  const contextual = params && contextualNativeFit(method, params, part, ctx);
  if (contextual) return contextual;
  if (!ctx.acceptsMethod(method)) return 'no';
  if (!params) return 'unknown';
  return matchExtensionArguments(ctx.args, params, {
    caller: ctx.site.inScope,
    declaration: declaringScope(part) ?? ctx.site.inScope,
    scopes: ctx.scopes,
  }).fit;
}

function invocationMethods(part: SymbolDefinition, ctx: Lookup) {
  const methods = ctx.model.methods.lookupAllByOwner(part.nodeId, ctx.site.name);
  const explicit = invocationTypeArguments(ctx.scopes, ctx.site);
  if (!explicit) return methods;
  return methods.filter((method) => method.typeParameters?.length === explicit.length);
}

function methodsAtLevel(
  parts: readonly SymbolDefinition[],
  ctx: Lookup,
): { decision?: Decision; foundMethods: boolean } {
  const possible: SymbolDefinition[] = [];
  let foundMethods = false;
  let proven = false;
  for (const part of parts) {
    for (const method of invocationMethods(part, ctx)) {
      const access = accessible(method, part, ctx);
      if (access === undefined)
        return {
          decision: refusal('unknown', 'csharp-member-accessibility', method),
          foundMethods,
        };
      // Only accessible members participate in invocation lookup at this level.
      // An inaccessible declaration leaves an accessible base overload in scope.
      if (!access) continue;
      foundMethods = true;
      // This call is written through an instance. A static method cannot compete
      // with its instance overloads or an applicable extension.
      if (invocationFacts(method, ctx.scopes)?.static) continue;
      const fit = methodFit(method, part, ctx);
      if (fit !== 'no') possible.push(method);
      proven ||= fit === 'yes';
    }
  }
  return { decision: selectMethod(possible, proven, ctx), foundMethods };
}

/** A nullable primitive converts to object by boxing. There is no implicit
 * conversion in the other direction. Leave other pairs to ordinary ranking. */
function betterNullTarget(possible: SymbolDefinition[], ctx: Lookup): SymbolDefinition | undefined {
  if (possible.length !== 2 || ctx.args.length !== 1 || ctx.args[0].type !== 'null')
    return undefined;
  const types = possible.map((method) => {
    const params = invocationFacts(method, ctx.scopes)?.parameters;
    if (method.typeParameters?.length || params?.length !== 1) return undefined;
    const [param] = params;
    return param.mode || param.variadic ? undefined : param.type;
  });
  const object = types.findIndex((type) => type === 'object' || type === 'object?');
  if (object < 0) return undefined;
  const other = types[1 - object];
  if (
    !other?.endsWith('?') ||
    other === 'object?' ||
    !isCsharpReservedTypeKeyword(other.slice(0, -1))
  )
    return undefined;
  return possible[1 - object];
}

function fixedParameters(method: SymbolDefinition, scopes: ScopeResolutionIndexes) {
  if (method.typeParameters?.length) return;
  const params = invocationFacts(method, scopes)?.parameters;
  return params?.some((p) => p.variadic || p.mode) ? undefined : params;
}

/** Only a direct conversion from the actual primitive is evidence. An open
 * parameter, an alias with no unique declaration or a second input stays unknown. */
function scalarSlot(
  method: SymbolDefinition,
  args: readonly ExtensionArgument[],
  scopes: ScopeResolutionIndexes,
) {
  const params = fixedParameters(method, scopes);
  if (!params || params.length !== args.length || !method.ownerId) return;
  const index = params.findIndex((p) => !isCsharpReservedTypeKeyword(p.type));
  if (index < 0 || !isCsharpReservedTypeKeyword(args[index].type)) return;
  const owner = scopes.defs.get(method.ownerId);
  if (!owner) return;
  const parts = contextualTypeParts(owner, params[index].type, scopes);
  if (parts?.length !== 1) return;
  const conversion = invocationFacts(parts[0], scopes)?.scalarConversion;
  if (conversion?.input !== args[index].type) return;
  return { params, owner, index, conversion };
}

export function hasScalarOverload(
  methods: readonly SymbolDefinition[],
  args: readonly ExtensionArgument[],
  scopes: ScopeResolutionIndexes,
): boolean {
  return (
    methods.length > 1 &&
    args.length > 0 &&
    args.every((arg) => !arg.name && !arg.mode && isCsharpReservedTypeKeyword(arg.type)) &&
    methods.some((method) => scalarSlot(method, args, scopes))
  );
}

function convertedMethod(possible: SymbolDefinition[], ctx: Lookup): SymbolDefinition | undefined {
  if (!ctx.args.length || ctx.args.some((arg) => arg.mode || arg.name)) return;
  for (const method of possible) {
    const slot = scalarSlot(method, ctx.args, ctx.scopes);
    if (!slot) continue;
    const { conversion, index, params, owner } = slot;
    // Check every other argument even after proving the user-defined conversion.
    const checked = params.map((p, i) => (i === index ? { ...p, type: conversion.input } : p));
    const fit = matchExtensionArguments(ctx.args, checked, {
      caller: ctx.site.inScope,
      declaration: declaringScope(owner) ?? ctx.site.inScope,
      scopes: ctx.scopes,
    });
    if (fit.fit !== 'yes') continue;
    if (possible.length === 1) return method;
    if (
      params.length === 1 &&
      possible.every((other) => {
        if (method === other) return true;
        const targets = fixedParameters(other, ctx.scopes);
        if (targets?.length !== 1) return false;
        const type = targets[0].type;
        // No exact match, and the struct converts to the competing type only one way.
        return (
          type !== conversion.input &&
          conversion.outputs.includes(type) &&
          literalRulesOut({ type }, conversion.input)
        );
      })
    )
      return method;
  }
  return undefined;
}

function selectMethod(possible: SymbolDefinition[], proven: boolean, ctx: Lookup): Decision {
  const method = possible[0];
  if (!method) return undefined;
  const converted = convertedMethod(possible, ctx);
  if (converted) return { kind: 'resolved', definition: converted };
  if (!proven)
    return {
      kind: 'unknown',
      candidateIds: possible.map((m) => m.nodeId),
      detail: 'csharp-instance-method-arguments',
    };
  if (possible.length > 1) {
    const winner = betterNullTarget(possible, ctx);
    return winner ? { kind: 'resolved', definition: winner } : 'method-group';
  }
  return { kind: 'resolved', definition: method };
}

function hasReceiverEvent(ctx: Lookup): boolean {
  for (const level of ctx.hierarchy.levels) {
    for (const part of level) {
      const fields = ctx.model.fields.lookupAllByOwner(part.nodeId, ctx.site.name);
      if (fields.some((field) => invocationFacts(field, ctx.scopes)?.event)) return true;
    }
  }
  return false;
}

/** Invocation lookup removes non-invocable members before applying hiding.
 * An accessible method group hides fields in base classes, even when none
 * of its signatures accepts these arguments. */
export function lookupInvocationMember(ctx: Lookup): Decision {
  if (ctx.onlyEvents && !hasReceiverEvent(ctx)) return undefined;
  let hideFields = invocationTypeArguments(ctx.scopes, ctx.site) !== undefined;
  for (const level of ctx.hierarchy.levels) {
    const field = !hideFields && fieldsAtLevel(level, ctx);
    if (field) return field;
    const { decision, foundMethods } = methodsAtLevel(level, ctx);
    if (decision) return decision;
    hideFields ||= foundMethods;
  }
  if (ctx.hierarchy.incomplete) {
    return {
      kind: 'unknown',
      candidateIds: [],
      candidateSetComplete: false,
      detail: 'csharp-incomplete-base-types',
    };
  }
  return undefined;
}
