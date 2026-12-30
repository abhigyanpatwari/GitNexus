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
import {
  bindsTypeParameter,
  findEnclosingClassDef,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import {
  extensionArguments,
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
import { csharpArityCompatibility, hasUnboundNamedArgument } from './arity.js';
import { invocationHierarchy, type InvocationHierarchy } from './invocation-hierarchy.js';
import {
  actualArguments,
  explicitArgumentFit,
  literalRulesOut,
  matchExtensionArguments,
  type Fit,
} from './extension-applicability.js';

interface Lookup {
  site: ReferenceSite;
  scopes: ScopeResolutionIndexes;
  model: SemanticModel;
  hierarchy: InvocationHierarchy;
  onlyEvents: boolean;
  args: readonly ExtensionArgument[];
  acceptsMethod: (def: SymbolDefinition) => boolean;
}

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

type AccessContext = Pick<Lookup, 'site' | 'scopes'> &
  (Pick<Lookup, 'hierarchy'> | { staticAccess: true });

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
  // The receiver-type restriction on protected instance access does not
  // apply to a protected static member qualified by its declaring type.
  return (
    derived.owners.has(owner.nodeId) &&
    ('staticAccess' in ctx || ctx.hierarchy.owners.has(caller.nodeId))
  );
}

function acceptsConstructorArity(
  parameters: readonly ExtensionParameter[],
  count: number,
): boolean {
  const minimum = parameters.filter((p) => !p.optional && !p.variadic).length;
  return count >= minimum && (count <= parameters.length || parameters.some((p) => p.variadic));
}

function partialConstructorFit(
  def: SymbolDefinition,
  part: SymbolDefinition,
  args: readonly ExtensionArgument[],
  ctx: AccessContext,
): Fit {
  const facts = invocationFacts(def, ctx.scopes);
  if (!facts?.parameters) return 'unknown';
  if (facts.static || !acceptsConstructorArity(facts.parameters, args.length)) return 'no';
  const visible = visibleFrom(facts.visibility, part, ctx);
  if (visible === false) return 'no';
  const fit = matchExtensionArguments(args, facts.parameters, {
    caller: ctx.site.inScope,
    declaration: declaringScope(part) ?? ctx.site.inScope,
    scopes: ctx.scopes,
    argumentShapes: ctx.site.argumentTypeClasses,
  }).fit;
  return visible || fit === 'no' ? fit : 'unknown';
}

function partialConstructorArguments(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): readonly ExtensionArgument[] | undefined {
  if (site.arity === 0) return [];
  const path = scopes.scopeTree.getScope(site.inScope)?.filePath;
  const recorded = path && extensionArguments(scopes, path, site);
  if (!recorded || recorded.length !== site.arity) return undefined;
  const args = actualArguments(recorded, site.inScope, scopes);
  // Object construction records labels and modes on the reference site.
  if (!site.argumentDetails) return args;
  if (site.argumentDetails.some((detail) => detail.invalidReason)) return undefined;
  return args.map((arg, i) => {
    const detail = site.argumentDetails?.[i];
    return detail
      ? {
          ...arg,
          name: detail.name ?? arg.name,
          mode: detail.mode ?? arg.mode,
          integer: detail.constantValue ?? arg.integer,
        }
      : arg;
  });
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
  const candidates = parts.flatMap((part) =>
    model.methods
      .lookupAllByOwner(part.nodeId, part.qualifiedName?.split('.').at(-1) ?? site.name)
      .filter((def) => def.type === 'Constructor')
      .map((def) => ({ def, part })),
  );
  if (!candidates.length) return undefined;
  const args = partialConstructorArguments(site, scopes);
  if (!args) return refusal('unknown', 'csharp-partial-constructor-arguments', owner);
  const ctx = { site, scopes, hierarchy: invocationHierarchy(owner, scopes) };
  const possible = candidates
    .map(({ def, part }) => ({ def, fit: partialConstructorFit(def, part, args, ctx) }))
    .filter(({ fit }) => fit !== 'no');
  if (possible.length === 1 && possible[0].fit === 'yes')
    return { kind: 'resolved', definition: possible[0].def };
  return refusal(possible.length ? 'unknown' : 'inapplicable', 'csharp-partial-constructor', owner);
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

/** The receiver of a protected instance member must have the accessing
 * type or a subtype. A base access uses the enclosing instance. */
export function protectedReceiverAllowed(
  method: SymbolDefinition,
  receiver: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (!site.explicitReceiver || site.explicitReceiver.name === 'base') return true;
  const facts = invocationFacts(method, scopes);
  if (facts?.static || !facts?.visibility?.includes('protected')) return true;
  const declaring = method.ownerId && scopes.defs.get(method.ownerId);
  if (!declaring) return false;
  return (
    visibleFrom(facts.visibility, declaring, {
      site,
      scopes,
      hierarchy: invocationHierarchy(receiver, scopes),
    }) === true
  );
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

/** A contextual keyword in the caller can name a source type in the callee.
 * A source conversion operator could make the call legal even then. */
export function shadowedNativeFit(
  method: SymbolDefinition,
  actual: string,
  scopes: ScopeResolutionIndexes,
): Fit | undefined {
  const params = fixedParameters(method, scopes);
  if (params?.length !== 1) return undefined;
  const name = params[0].type.replace(/\?$/u, '');
  if (!isCsharpNativeInteger(name)) return undefined;
  const owner = method.ownerId && scopes.defs.get(method.ownerId);
  if (!owner) return 'unknown';
  const parts = contextualTypeParts(owner, name, scopes);
  if (parts?.length) return nativeInputFit(parts, actual, scopes) === 'no' ? 'no' : 'unknown';
  return parts === null || !invocationTypeNames(scopes)?.predefinedKeyword(owner, name)
    ? 'unknown'
    : undefined;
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

/** The same contextual spelling can denote a different type in the caller.
 * Only compare native signedness and lifting after both lookups succeeded. */
function nativeVariableFit(actual: string, target: string, ctx: Lookup): Fit {
  const source = actual.replace(/\?$/u, '');
  const input = target.replace(/\?$/u, '');
  if (!isCsharpNativeInteger(source) || !isCsharpNativeInteger(input)) return 'unknown';
  const { inScope } = ctx.site;
  const owner = findEnclosingClassDef(inScope, ctx.scopes);
  if (!owner || bindsTypeParameter(inScope, source, ctx.scopes)) return 'unknown';
  const parts = contextualTypeParts(owner, source, ctx.scopes);
  if (parts === null || parts?.length) return 'unknown';
  if (invocationTypeNames(ctx.scopes)?.predefinedKeyword(owner, source) !== source)
    return 'unknown';
  return source === input && (actual === source || target.endsWith('?')) ? 'yes' : 'no';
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
  if (params.length !== 1 || ctx.args.length !== 1) return 'unknown';
  const name = param.type.replace(/\?$/u, '');
  if (param.mode || arg.mode || param.variadic || !isCsharpNativeInteger(name)) return 'unknown';
  if (method.typeParameters?.some((p) => canonicalName(p.name) === name)) return 'unknown';
  if (arg.name && arg.name !== param.name) return 'no';
  const parts = contextualTypeParts(part, name, ctx.scopes);
  if (parts === null) return 'unknown';
  const reserved = isCsharpReservedTypeKeyword(arg.type);
  if (parts?.length) return reserved ? nativeInputFit(parts, arg.type, ctx.scopes) : 'unknown';
  const keyword = invocationTypeNames(ctx.scopes)?.predefinedKeyword(part, name);
  if (!keyword) return 'unknown';
  const type = keyword + param.type.slice(name.length);
  if (!reserved) return nativeVariableFit(arg.type, type, ctx);
  return matchExtensionArguments(ctx.args, [{ ...param, type }], {
    caller: ctx.site.inScope,
    declaration: declaringScope(part) ?? ctx.site.inScope,
    scopes: ctx.scopes,
  }).fit;
}

function methodFit(method: SymbolDefinition, part: SymbolDefinition, ctx: Lookup): Fit {
  const explicit = invocationTypeArguments(ctx.scopes, ctx.site);
  if (explicit) {
    const fit = explicitArgumentFit(method, ctx.args, explicit, {
      caller: ctx.site.inScope,
      declaration: declaringScope(part) ?? ctx.site.inScope,
      scopes: ctx.scopes,
    });
    if (fit) return fit;
  }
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

export function fixedParameters(method: SymbolDefinition, scopes: ScopeResolutionIndexes) {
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
  if (params?.length !== args.length || !method.ownerId) return;
  const index = params.findIndex((p) => !isCsharpReservedTypeKeyword(p.type));
  if (index < 0 || !isCsharpReservedTypeKeyword(args[index].type)) return;
  const owner = scopes.defs.get(method.ownerId);
  if (!owner) return;
  const parts = contextualTypeParts(owner, params[index].type, scopes);
  if (parts?.length !== 1) return;
  const conversion = invocationFacts(parts[0], scopes)?.scalarConversion;
  if (!conversion?.input || conversion.input !== args[index].type) return;
  return {
    params,
    owner,
    index,
    conversion: { input: conversion.input, outputs: conversion.outputs },
  };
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
        // No exact match, and the declared type converts to the competitor only one way.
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

function namedArgumentMatch(
  method: SymbolDefinition,
  args: readonly ExtensionArgument[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
) {
  const params = invocationFacts(method, scopes)?.parameters;
  const owner = method.ownerId && scopes.defs.get(method.ownerId);
  if (!params || !owner) return 'unknown';
  if (method.typeParameters?.length) {
    // An unmatched label rules out the method before type inference.
    const names = params.map((p) => p.name);
    return hasUnboundNamedArgument(args, names, params.length) ? 'no' : 'unknown';
  }
  const match = matchExtensionArguments(args, params, {
    caller: site.inScope,
    declaration: declaringScope(owner) ?? site.inScope,
    scopes,
  });
  if (match.fit !== 'yes') return match.fit;
  return match.types.every((type, i) => isCsharpReservedTypeKeyword(type) && type === args[i].type)
    ? 'exact'
    : 'applicable';
}

/** A named argument may occupy a different slot in each overload. Only an
 * exact match or a single applicable signature decides this comparison. */
function namedWinner(
  methods: readonly SymbolDefinition[],
  args: readonly ExtensionArgument[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  if (!methods.length || !args.some((arg) => arg.name)) return;
  const applicable: SymbolDefinition[] = [];
  const exact: SymbolDefinition[] = [];
  for (const method of methods) {
    const match = namedArgumentMatch(method, args, site, scopes);
    if (match === 'unknown') return;
    if (match === 'no') continue;
    applicable.push(method);
    if (match === 'exact') exact.push(method);
  }
  if (exact.length === 1) return exact[0];
  return applicable.length === 1 ? applicable[0] : undefined;
}

export function namedStaticMethod(
  owner: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  if (
    site.callForm !== 'member' ||
    site.explicitReceiver?.name !== owner.qualifiedName?.split('.').at(-1)
  )
    return;
  const path = scopes.scopeTree.getScope(site.inScope)?.filePath;
  const args = path && extensionArguments(scopes, path, site);
  if (!args || !args.some((a) => a.name) || invocationTypeArguments(scopes, site)) return;
  const methods: SymbolDefinition[] = [];
  for (const method of model.methods.lookupAllByOwner(owner.nodeId, site.name)) {
    const facts = invocationFacts(method, scopes);
    if (!facts) return;
    if (!facts.static) continue;
    const allowed = visibleFrom(facts.visibility, owner, { site, scopes, staticAccess: true });
    if (allowed === undefined) return;
    if (allowed) methods.push(method);
  }
  const definition = namedWinner(
    methods,
    actualArguments(args, site.inScope, scopes),
    site,
    scopes,
  );
  if (definition) return { kind: 'resolved', definition };
}

export const resolveCsharpNamedCall: NonNullable<ScopeResolver['resolveUnqualifiedCall']> = (
  site,
  scopes,
  model,
) => {
  if (site.argumentTypes !== undefined) return;
  const path = scopes.scopeTree.getScope(site.inScope)?.filePath;
  const args = path && extensionArguments(scopes, path, site);
  if (!args || !args.some((arg) => arg.name) || invocationTypeArguments(scopes, site)) return;
  const owner = findEnclosingClassDef(site.inScope, scopes);
  if (!owner) return;
  const lookup = { position: site.atRange, purpose: 'value' as const, callee: true };
  const claim = lookupNameClaim(site.inScope, site.name, scopes, lookup);
  if (
    claim.typeBinding ||
    claim.bindings.some(({ def }) => def.type !== 'Method' || def.ownerId !== owner.nodeId)
  )
    return;
  const caller = scopes.scopeTree
    .getScope(site.callerScope ?? site.inScope)
    ?.ownedDefs.find((d) => d.type === 'Method');
  const methods = model.methods.lookupAllByOwner(owner.nodeId, site.name);
  if (
    !caller ||
    (invocationFacts(caller, scopes)?.static &&
      methods.some((m) => !invocationFacts(m, scopes)?.static))
  )
    return;
  const definition = namedWinner(
    methods,
    actualArguments(args, site.inScope, scopes),
    site,
    scopes,
  );
  if (definition) return { kind: 'resolved', definition };
};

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
    const winner =
      betterNullTarget(possible, ctx) ?? namedWinner(possible, ctx.args, ctx.site, ctx.scopes);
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
