import type { ReferenceSite, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';
import { findReceiverTypeBinding } from '../../scope-resolution/scope/walkers.js';
import { frameworkArgumentType } from './array-conversions.js';
import { constructedReceiverAt, type ConstructedReceiver } from './constructed-receiver.js';
import { matchExtensionArguments, type Fit } from './extension-applicability.js';
import {
  invocationFacts,
  invocationTypeNames,
  valueTypeOf,
  type ExtensionArgument,
  type ExtensionParameter,
} from './extension-facts.js';
import { canonicalName, isCsharpReservedTypeKeyword } from './identifiers.js';
import { invocationHierarchy } from './invocation-hierarchy.js';
import { declaringScope } from './invocation-members.js';
import type { ScopedTypeParameter } from './qualified-type-names.js';

function validReceiver(
  receiver: ConstructedReceiver,
  scopes: ScopeResolutionIndexes,
  onInvalid?: (fit: 'unknown' | 'no') => void,
): boolean {
  if (!receiver.parts.some((part) => invocationFacts(part, scopes)?.constraints?.length))
    return true;
  const fit = receiverConstraints(receiver, scopes);
  if (fit !== 'yes') onInvalid?.(fit);
  return fit === 'yes';
}

/** Leave ordinary members to the shared walk. Only a proven substitution
 * on a field or method chain can supply a more precise owner here. */
export function resolveCsharpReceiverChain(site: ReferenceSite, scopes: ScopeResolutionIndexes) {
  if (site.kind !== 'call' || !site.receiverChain) return;
  const receiver = constructedReceiverAt({ site, scopes }, (parent) =>
    validReceiver(parent, scopes),
  );
  if (!receiver?.substitutedType || receiver.parts.length !== 1) return;
  return { def: receiver.parts[0], declaredSpelling: receiver.substitutedType };
}

export function constructedMemberReceiver(
  owner: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  onInvalidParent?: (fit: 'unknown' | 'no') => void,
): ConstructedReceiver | null | undefined {
  if (!owner.typeParameters?.length && !(onInvalidParent && site.receiverChain)) return undefined;
  const receiver = constructedReceiverAt({ site, scopes }, (parent) =>
    validReceiver(parent, scopes, onInvalidParent),
  );
  if (!receiver) return receiver;
  return receiver.parts.some((part) => part.nodeId === owner.nodeId) ? receiver : null;
}

interface KnownTypeArgument {
  identity: string;
  kind: 'reference' | 'value' | 'nullable' | 'parameter';
  /** A struct alone does not prove the absence of managed fields. */
  unmanaged?: boolean;
}

function valueArgument(identity: string, nullable: boolean, unmanaged = false): KnownTypeArgument {
  return nullable
    ? { identity: identity + '?', kind: 'nullable' }
    : { identity, kind: 'value', unmanaged };
}

/** Binding facts retain source escaping in the compact "whereT:..." spelling. */
function typeParameterConstraint(clause: string) {
  const colon = clause.indexOf(':');
  if (!clause.startsWith('where') || colon <= 'where'.length) return undefined;
  return {
    parameter: canonicalName(clause.slice('where'.length, colon)),
    requirements: clause.slice(colon + 1).split(','),
  };
}

/** An open type parameter still has an identity. Its declaration also decides
 * whether a reference/value constraint or a null argument can be proved. */
function parameterArgument(
  parameter: ScopedTypeParameter,
  name: string,
  nullable: boolean,
  scopes: ScopeResolutionIndexes,
): KnownTypeArgument | undefined {
  const clauses = invocationFacts(parameter.owner, scopes)?.constraints;
  const key = canonicalName(name);
  const bound = clauses?.map(typeParameterConstraint).find((c) => c?.parameter === key)
    ?.requirements[0];
  if (bound === 'struct' || bound === 'unmanaged')
    return valueArgument(parameter.identity, nullable, bound === 'unmanaged');
  if (bound === 'class' || bound === 'class?')
    return { identity: parameter.identity, kind: 'reference' };
  return nullable ? undefined : { identity: parameter.identity, kind: 'parameter' };
}

function knownTypeArgument(
  raw: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
): KnownTypeArgument | undefined {
  const nullable = raw.endsWith('?');
  const type = nullable ? raw.slice(0, -1) : raw;
  const keyword = frameworkArgumentType(type, scope, scopes);
  if (keyword === 'void') return undefined;
  if (keyword === 'object' || keyword === 'string') return { identity: keyword, kind: 'reference' };
  if (keyword && isCsharpReservedTypeKeyword(keyword))
    return valueArgument(keyword, nullable, true);
  return sourceTypeArgument(type, nullable, scope, scopes);
}

function sourceTypeArgument(
  type: string,
  nullable: boolean,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
): KnownTypeArgument | undefined {
  const file = scopes.scopeTree.getScope(scope)?.filePath;
  const names = invocationTypeNames(scopes);
  if (!file || !names) return undefined;
  const parameter = names.typeParameterAt(file, scope, type);
  if (parameter) return parameterArgument(parameter, type, nullable, scopes);
  const parts = names.sourcePartsAt(file, scope, type);
  if (parts?.length !== 1) return undefined;
  const def = parts[0];
  const facts = invocationFacts(def, scopes);
  if (!facts?.topLevelVisibility || facts.static || def.typeParameters?.length) return undefined;
  if (
    def.filePath !== file &&
    facts.topLevelVisibility !== 'public' &&
    !(facts.topLevelVisibility === 'internal' && names.sameAssembly(def.filePath, file))
  )
    return undefined;
  const value = valueTypeOf(def, scopes);
  if (value === 'ref') return undefined;
  if (value === 'boxable' || def.type === 'Enum')
    return valueArgument(def.nodeId, nullable, def.type === 'Enum');
  return { identity: def.nodeId, kind: 'reference' };
}

function requiredTypeFit(
  requirement: string,
  type: KnownTypeArgument,
  part: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): Fit {
  if (requirement === 'class' || requirement === 'class?')
    return type.kind === 'reference' ? 'yes' : 'no';
  if (requirement === 'struct') return type.kind === 'value' ? 'yes' : 'no';
  if (requirement === 'unmanaged') {
    if (type.kind !== 'value') return 'no';
    return type.unmanaged ? 'yes' : 'unknown';
  }
  // Other constraint forms, including generic interface constructions, need their own evidence.
  if (!/^[\p{ID_Start}_][\p{ID_Continue}.]*$/u.test(requirement)) return 'unknown';
  const required = invocationTypeNames(scopes)?.lookup(part, requirement);
  const actual = scopes.defs.get(type.identity);
  if (!actual || required?.length !== 1 || !['Class', 'Interface'].includes(required[0].type))
    return 'unknown';
  const hierarchy = invocationHierarchy(actual, scopes);
  if (hierarchy.owners.has(required[0].nodeId)) return 'yes';
  return hierarchy.incomplete ? 'unknown' : 'no';
}

function constraintFit(
  clause: string,
  part: SymbolDefinition,
  args: readonly KnownTypeArgument[],
  scopes: ScopeResolutionIndexes,
): Fit {
  const constraint = typeParameterConstraint(clause);
  if (!constraint) return 'unknown';
  const index =
    part.typeParameters?.findIndex((p) => canonicalName(p.name) === constraint.parameter) ?? -1;
  const type = args[index];
  if (!type || type.kind === 'parameter') return 'unknown';
  const fits = new Set(
    constraint.requirements.map((requirement) => requiredTypeFit(requirement, type, part, scopes)),
  );
  if (fits.has('no')) return 'no';
  return fits.has('unknown') ? 'unknown' : 'yes';
}

function receiverConstraints(receiver: ConstructedReceiver, scopes: ScopeResolutionIndexes): Fit {
  const args: KnownTypeArgument[] = [];
  for (const arg of receiver.arguments) {
    const type = knownTypeArgument(arg.type, arg.scope, scopes);
    if (!type) return 'unknown';
    args.push(type);
  }
  const fits = new Set(
    receiver.parts.flatMap(
      (part) =>
        invocationFacts(part, scopes)?.constraints?.map((c) =>
          constraintFit(c, part, args, scopes),
        ) ?? ['unknown' as const],
    ),
  );
  if (fits.has('no')) return 'no';
  return fits.has('unknown') ? 'unknown' : 'yes';
}

/** A constrained receiver must satisfy its bounds before overload, delegate
 * or extension lookup. Keep unproved bounds distinct from a known violation. */
export function rejectConstructedTypeConstraint(
  owner: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  let failure: 'no' | 'unknown' | undefined;
  const reject = (fit: 'no' | 'unknown') => {
    failure = fit;
  };
  const receiver = constructedMemberReceiver(owner, site, scopes, reject);
  if (receiver) validReceiver(receiver, scopes, reject);
  if (!failure) return;
  return {
    kind: failure === 'no' ? 'inapplicable' : 'unknown',
    detail: 'csharp-constructed-type-constraint',
    candidateIds: [],
  };
}

/** Explicit in (or ref with CS9191) requires addressable storage and identity.
 * Omitting the modifier allows a converted temporary instead. */
function explicitInFit(
  input: ExtensionArgument,
  actual: KnownTypeArgument | undefined,
  target: KnownTypeArgument,
): Fit {
  if (input.mode !== 'in' && input.mode !== 'ref') return 'no';
  if (!input.variable || input.storage === 'invalid') return 'no';
  if (input.mode === 'ref' && input.storage === 'readonly') return 'no';
  if (!actual || (input.storage !== 'writable' && input.storage !== 'readonly')) return 'unknown';
  return actual.identity === target.identity ? 'yes' : 'no';
}

function isNullableLift(actual: KnownTypeArgument | undefined, target: KnownTypeArgument): boolean {
  return (
    actual?.kind === 'value' &&
    target.kind === 'nullable' &&
    target.identity === actual.identity + '?'
  );
}

function nominalInputFit(
  input: ExtensionArgument,
  formal: ExtensionParameter,
  target: KnownTypeArgument,
  actualScope: ScopeId,
  scopes: ScopeResolutionIndexes,
): Fit | undefined {
  if (input.name && input.name !== formal.name) return 'no';
  if (input.mode && !formal.mode) return 'no';
  if (formal.variadic || (formal.mode && formal.mode !== 'in')) return undefined;
  const actual = knownTypeArgument(input.type, actualScope, scopes);
  if (input.mode) return explicitInFit(input, actual, target);
  if (input.type === 'default') return 'yes';
  if (input.type === 'null' && target.kind === 'parameter') return 'unknown';
  if (input.type === 'null') return target.kind === 'value' ? 'no' : 'yes';
  if (actual?.identity === target.identity || isNullableLift(actual, target)) return 'yes';
  return referenceInputFit(actual, target, scopes);
}

function referenceInputFit(
  actual: KnownTypeArgument | undefined,
  target: KnownTypeArgument,
  scopes: ScopeResolutionIndexes,
): Fit | undefined {
  if (actual?.kind !== 'reference' || target.kind !== 'reference') return undefined;
  if (target.identity === 'object') return 'yes';
  const source = scopes.defs.get(actual.identity);
  return source && invocationHierarchy(source, scopes).owners.has(target.identity)
    ? 'yes'
    : undefined;
}

/** Rank closed scalar overloads using the type of the actual receiver.
 * Keep declaration IDs intact and never specialize the shared definitions. */
export function constructedScalarOverloads(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): readonly SymbolDefinition[] | undefined {
  const parameters = owner.typeParameters;
  if (!parameters?.length) return;
  const receiver = constructedMemberReceiver(owner, site, scopes);
  if (!receiver || receiverConstraints(receiver, scopes) !== 'yes') return;
  const views: SymbolDefinition[] = [];
  let substituted = false;
  for (const method of methods) {
    const formals = invocationFacts(method, scopes)?.parameters;
    if (method.typeParameters?.length || formals?.length !== 1) return;
    const formal = formals[0];
    if (formal.mode || formal.variadic) return;
    if (isCsharpReservedTypeKeyword(formal.type)) {
      views.push(method);
      continue;
    }
    const index = parameters.findIndex((p) => canonicalName(p.name) === canonicalName(formal.type));
    if (index < 0) return;
    const argument = receiver.arguments[index];
    const type = argument && knownTypeArgument(argument.type, argument.scope, scopes)?.identity;
    if (!type || !isCsharpReservedTypeKeyword(type)) return;
    views.push({ ...method, parameterTypes: [type], declaredParameterTypes: [type] });
    substituted = true;
  }
  return substituted ? views : undefined;
}

/** An owner parameter is bound at the receiver declaration. A concrete method
 * formal retains its own declaration scope even on the same constructed type. */
export function constructedParameterFit(
  receiver: ConstructedReceiver,
  owner: SymbolDefinition,
  args: readonly ExtensionArgument[],
  params: readonly ExtensionParameter[],
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
): Fit | undefined {
  if (
    params.length !== 1 ||
    args.length !== 1 ||
    !receiver.parts.some((part) => part.nodeId === owner.nodeId)
  )
    return undefined;
  const formal = params[0];
  const index =
    owner.typeParameters?.findIndex((p) => canonicalName(p.name) === canonicalName(formal.type)) ??
    -1;
  const constraints = receiverConstraints(receiver, scopes);
  if (constraints !== 'yes') return constraints;
  const type = index < 0 ? formal.type : receiver.arguments[index]?.type;
  const declaration = index < 0 ? declaringScope(owner) : receiver.arguments[index]?.scope;
  const target = type && declaration ? knownTypeArgument(type, declaration, scopes) : undefined;
  if (!type || !target || !declaration) return index < 0 ? undefined : 'unknown';
  const input = args[0];
  const source = input.variable && findReceiverTypeBinding(caller, input.variable, scopes);
  const actualScope = source ? source.declaredAtScope : caller;
  // Canonicalize in the receiver's scope so qualified and aliased framework
  // types get the same conversions as keywords, including boxing to object.
  if (index >= 0 && isCsharpReservedTypeKeyword(target.identity.replace(/\?$/u, '')))
    return matchExtensionArguments(args, [{ ...formal, type: target.identity }], {
      caller: actualScope,
      declaration,
      scopes,
    }).fit;
  return (
    nominalInputFit(input, formal, target, actualScope, scopes) ??
    (index < 0 ? undefined : 'unknown')
  );
}
