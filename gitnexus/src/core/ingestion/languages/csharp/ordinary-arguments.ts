import { type ReferenceSite, type ScopeId, type SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';
import {
  findClassBindingInScope,
  findEnclosingClassDef,
  findReceiverTypeBinding,
} from '../../scope-resolution/scope/walkers.js';
import { isClosedPredefined } from './conversion-rank.js';
import { conversionType } from './conversion-type.js';
import { constructedMemberReceiver, constructedParameterFit } from './constructed-member.js';
import {
  actualArguments,
  explicitArgumentFit,
  matchExtensionArguments,
  type Fit,
} from './extension-applicability.js';
import {
  extensionArguments,
  hasEnclosingInstance,
  hasImplicitConstruction,
  invocationFacts,
  invocationTypeArguments,
  invocationTypeNames,
  valueTypeOf,
  type ExtensionArgument,
  type ExtensionParameter,
} from './extension-facts.js';
import { isNativeInteger } from './native-integers.js';
import { invocationHierarchy } from './invocation-hierarchy.js';
import { declaringScope, shadowedNativeFit } from './invocation-members.js';

type Context = { caller: ScopeId; declaration: ScopeId; scopes: ScopeResolutionIndexes };

type Caller = Pick<Context, 'caller' | 'scopes'> & { explicit?: readonly string[] };

type ArgumentKind = 'value' | 'nullable-value' | 'reference' | 'ref-like';

function argumentEvidence(arg: ExtensionArgument, ctx: Caller): ExtensionArgument {
  const evidence = arg.evidence;
  if (!evidence || arg.type || evidence.nativeOperand) return arg;
  const path = ctx.scopes.scopeTree.getScope(ctx.caller)?.filePath;
  const names = invocationTypeNames(ctx.scopes);
  if (path && names?.typeParameterAt(path, ctx.caller, evidence.type)) return arg;
  if (evidence.defaultConstruction) {
    const actual = conversionType(ctx.caller, evidence.type, ctx.scopes, false);
    if (!actual || !hasImplicitConstruction(actual, ctx.scopes)) return arg;
  }
  if (isNativeInteger(evidence.type)) {
    const enclosing = findEnclosingClassDef(ctx.caller, ctx.scopes);
    if (!enclosing || !names?.predefinedKeyword(enclosing, evidence.type)) return arg;
    return {
      ...arg,
      type: evidence.type,
      integer: evidence.integer,
      evidence: { ...evidence, builtinNative: true },
    };
  }
  if (evidence.enumMember) {
    if (findReceiverTypeBinding(ctx.caller, evidence.type, ctx.scopes)) return arg;
    const owner = findClassBindingInScope(ctx.caller, evidence.type, ctx.scopes, undefined, {
      uniqueQualifiedNameFallback: false,
    });
    if (!owner || !invocationFacts(owner, ctx.scopes)?.enumMembers?.includes(evidence.enumMember))
      return arg;
  }
  return { ...arg, type: evidence.type, integer: evidence.integer };
}

/** Applicability and overload ranking need the same declaration-site proof
 * for contextual keywords in casts and variable declarations. */
export function ordinaryArguments(
  inputs: readonly ExtensionArgument[],
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
): ExtensionArgument[] {
  const ctx = { caller, scopes };
  return actualArguments(inputs, caller, scopes).map((arg) => argumentEvidence(arg, ctx));
}

function nullableKind(kind: ArgumentKind | undefined): ArgumentKind | undefined {
  if (kind === 'value') return 'nullable-value';
  return kind === 'reference' ? kind : undefined;
}

function argumentKind(type: string, ctx: Context): ArgumentKind | undefined {
  if (!type) return undefined;
  if (type.endsWith('?')) return nullableKind(argumentKind(type.slice(0, -1), ctx));
  if (type === 'string' || type === 'object' || type.endsWith(']')) return 'reference';
  const actual = findClassBindingInScope(ctx.caller, type, ctx.scopes, undefined, {
    uniqueQualifiedNameFallback: false,
  });
  if (actual) {
    const value = valueTypeOf(actual, ctx.scopes);
    if (value) return value === 'ref' ? 'ref-like' : 'value';
    if (['Class', 'Record', 'Interface', 'Delegate'].includes(actual.type)) return 'reference';
  }
  if (isClosedPredefined(type)) return 'value';
  return undefined;
}

/** Infer a single by-value type parameter from its input. Ref-like values require an
 * explicit anti-constraint, and null/default have no type from which to infer T. */
function inferredFit(
  def: SymbolDefinition,
  args: readonly ExtensionArgument[],
  params: readonly ExtensionParameter[],
  constraints: readonly string[],
  ctx: Context,
): Fit {
  const name = def.typeParameters?.[0]?.name;
  if (def.typeParameters?.length !== 1 || params.length !== 1 || params[0].type !== name)
    return 'unknown';
  const arg = args[0];
  if (!arg || args.length !== 1 || (arg.name && arg.name !== params[0].name)) return 'no';
  if (arg.mode || params[0].mode) return 'unknown';
  if (arg.type === 'null' || arg.type === 'default') return 'no';
  return constraintFit(name, argumentKind(arg.type, ctx), constraints);
}

function constraintFit(
  name: string,
  kind: ArgumentKind | undefined,
  constraints: readonly string[],
): Fit {
  if (!kind || constraints.length > 1) return 'unknown';
  if (kind === 'ref-like') return constraints.length ? 'unknown' : 'no';
  if (!constraints.length) return 'yes';
  const prefix = 'where' + name + ':';
  if (constraints[0] === prefix + 'class' || constraints[0] === prefix + 'class?')
    return kind === 'reference' ? 'yes' : 'no';
  if (constraints[0] === prefix + 'struct') return kind === 'value' ? 'yes' : 'no';
  return 'unknown';
}

function checkedArgumentFit(
  def: SymbolDefinition,
  args: readonly ExtensionArgument[],
  caller: Caller,
  constructed?: NonNullable<ReturnType<typeof constructedMemberReceiver>>,
): Fit | undefined {
  const owner = def.ownerId && caller.scopes.defs.get(def.ownerId);
  const facts = invocationFacts(def, caller.scopes);
  const declaration = owner && declaringScope(owner);
  if (!owner || !declaration || !facts?.parameters) return undefined;
  const ctx = { ...caller, declaration };
  if (caller.explicit) return explicitArgumentFit(def, args, caller.explicit, ctx) ?? 'unknown';
  if (args.length === 1 && args[0].evidence?.builtinNative) {
    const shadowed = shadowedNativeFit(def, args[0].type, caller.scopes);
    if (shadowed) return shadowed;
  }
  if (def.typeParameters?.length) {
    return facts.constraints
      ? inferredFit(def, args, facts.parameters, facts.constraints, ctx)
      : undefined;
  }
  const specialized =
    constructed &&
    constructedParameterFit(
      constructed,
      owner,
      args,
      facts.parameters,
      caller.caller,
      caller.scopes,
    );
  if (specialized) return specialized;
  const parameters = facts.parameters.map((p) =>
    p.type === 'dynamic' &&
    invocationTypeNames(caller.scopes)?.predefinedKeyword(owner, p.type) === 'dynamic'
      ? { ...p, type: 'object' }
      : p,
  );
  return matchExtensionArguments(args, parameters, ctx).fit;
}

function partialReceiverFits(
  method: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): boolean {
  const facts = invocationFacts(method, scopes);
  if (!facts || facts.explicitInterface) return false;
  if (facts.static) return site.explicitReceiver === undefined;
  return facts.static === false && hasEnclosingInstance(site, scopes);
}

function resolvePartialThis(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  verdicts: readonly (Fit | undefined)[],
): ReceiverMemberResolution | undefined {
  const receiver = site.explicitReceiver?.name;
  if (
    (receiver !== undefined && receiver !== 'this') ||
    methods.some((def) => def.ownerId === owner.nodeId)
  )
    return undefined;
  const parts = invocationTypeNames(scopes)?.parts(owner);
  if (!parts || parts.length < 2) return undefined;
  const possible = methods.filter((_, i) => verdicts[i] !== 'no');
  if (!possible.length) return undefined;
  const only = possible.length === 1 ? possible[0] : undefined;
  if (
    only &&
    parts.some((part) => part.nodeId === only.ownerId) &&
    verdicts[methods.indexOf(only)] === 'yes' &&
    partialReceiverFits(only, site, scopes)
  )
    return { kind: 'resolved', definition: only };
  return {
    kind: 'unknown',
    detail: 'csharp-partial-method-overload',
    candidateIds: possible.map((def) => def.nodeId),
  };
}

/** A lexical type alias can make equal parameter and argument spellings
 * refer to different types. Never let spelling-based ranking break that tie. */
function aliasedTarget(
  def: SymbolDefinition,
  args: readonly ExtensionArgument[],
  scopes: ScopeResolutionIndexes,
): boolean {
  const owner = def.ownerId && scopes.defs.get(def.ownerId);
  const declaration = owner && declaringScope(owner);
  if (!owner || !declaration) return false;
  const names = invocationTypeNames(scopes);
  return (
    invocationFacts(def, scopes)?.parameters?.some(
      ({ type }) =>
        args.some((arg) => arg.type === type) &&
        names?.receiverAlias(owner.filePath, declaration, type) !== undefined,
    ) === true
  );
}

/** Arity can leave one declaration even when no legal invocation exists. A sole
 * survivor cannot use that shortcut when an argument conversion is unproved. */
export function ordinaryArgumentRefusal(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  const path = scopes.scopeTree.getScope(site.inScope)?.filePath;
  if (!path || !owner.declarationRange || !methods.length) return undefined;
  const inputs = site.arity === 0 ? [] : extensionArguments(scopes, path, site);
  if (!inputs) return undefined;
  const ctx = { caller: site.inScope, scopes, explicit: invocationTypeArguments(scopes, site) };
  const args = ordinaryArguments(inputs, site.inScope, scopes);
  const receiver = constructedMemberReceiver(owner, site, scopes);
  if (receiver === null)
    return { kind: 'unknown', detail: 'csharp-constructed-receiver-unresolved', candidateIds: [] };
  const verdicts = methods.map((def) =>
    checkedArgumentFit(def, args, ctx, methods.length === 1 ? receiver : undefined),
  );
  if (methods.some((def, i) => verdicts[i] === 'unknown' && aliasedTarget(def, args, scopes)))
    return {
      kind: 'unknown',
      detail: 'csharp-argument-conversion-unproven',
      candidateIds: methods.map((def) => def.nodeId),
    };
  const partial = resolvePartialThis(owner, methods, site, scopes, verdicts);
  if (partial) return partial;
  if (verdicts.some((fit) => fit === undefined || fit === 'yes')) return undefined;
  const unknownCount = verdicts.filter((fit) => fit === 'unknown').length;
  if (unknownCount > 1 || invocationHierarchy(owner, scopes).incomplete) return undefined;
  const uncertain = unknownCount === 1;
  return {
    kind: uncertain ? 'unknown' : 'inapplicable',
    detail: uncertain ? 'csharp-argument-conversion-unproven' : 'incompatible-argument',
    candidateIds: methods.map((def) => def.nodeId),
  };
}
