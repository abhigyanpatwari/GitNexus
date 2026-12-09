import type { ReferenceSite, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';
import {
  findEnclosingClassDef,
  findReceiverTypeBinding,
} from '../../scope-resolution/scope/walkers.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { matchExtensionArguments, type Fit } from './extension-applicability.js';
import {
  invocationFacts,
  invocationTypeNames,
  valueTypeOf,
  type ExtensionArgument,
  type ExtensionParameter,
} from './extension-facts.js';
import { canonicalName, isCsharpReservedTypeKeyword } from './identifiers.js';
import { declaringScope } from './invocation-members.js';
import type { ScopedTypeParameter } from './qualified-type-names.js';

interface ConstructedReceiver {
  scope: ScopeId;
  arguments: readonly string[];
  parts: readonly SymbolDefinition[];
}

function receiverBinding(site: ReferenceSite, scopes: ScopeResolutionIndexes) {
  const name = site.explicitReceiver?.name;
  if (!name) return undefined;
  if (!site.receiverChain) return findReceiverTypeBinding(site.inScope, name, scopes);
  const chain = decodeReceiverChain(site.receiverChain);
  if (chain?.baseReceiverName !== 'this' || chain.truncated || chain.steps.length !== 1)
    return undefined;
  const field = chain.steps[0];
  const self = findEnclosingClassDef(site.inScope, scopes);
  const scope = self && declaringScope(self);
  return scope && field.kind === 'field'
    ? findReceiverTypeBinding(scope, field.name, scopes)
    : undefined;
}

export function constructedMemberReceiver(
  owner: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ConstructedReceiver | null | undefined {
  if (!owner.typeParameters?.length) return undefined;
  const binding = receiverBinding(site, scopes);
  if (!binding) return undefined;
  const raw = binding.declaredSpelling ?? binding.rawName;
  const args = typeApplicationArguments(raw);
  if (!args) return undefined;
  const scope = binding.declaredAtScope;
  const file = scopes.scopeTree.getScope(scope)?.filePath;
  const parts = file
    ? invocationTypeNames(scopes)?.constructedPartsAt(file, scope, raw)
    : undefined;
  if (!parts) return undefined;
  return parts.some((part) => part.nodeId === owner.nodeId)
    ? { scope, arguments: args, parts }
    : null;
}

interface KnownTypeArgument {
  identity: string;
  kind: 'reference' | 'value' | 'nullable' | 'parameter';
}

function valueArgument(identity: string, nullable: boolean): KnownTypeArgument {
  return nullable ? { identity: identity + '?', kind: 'nullable' } : { identity, kind: 'value' };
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
  if (clauses?.includes('where' + name + ':struct'))
    return valueArgument(parameter.identity, nullable);
  if (clauses?.includes('where' + name + ':class'))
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
  if (type === 'void') return undefined;
  if (type === 'object' || type === 'string') return { identity: type, kind: 'reference' };
  if (isCsharpReservedTypeKeyword(type)) return valueArgument(type, nullable);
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
  if (value === 'boxable' || def.type === 'Enum') return valueArgument(def.nodeId, nullable);
  return { identity: def.nodeId, kind: 'reference' };
}

function constraintFit(
  clause: string,
  part: SymbolDefinition,
  args: readonly KnownTypeArgument[],
): Fit {
  const index =
    part.typeParameters?.findIndex(
      (p) => clause === `where${p.name}:class` || clause === `where${p.name}:struct`,
    ) ?? -1;
  const type = args[index];
  if (!type || type.kind === 'parameter') return 'unknown';
  const requiredKind = clause.endsWith(':class') ? 'reference' : 'value';
  return type.kind === requiredKind ? 'yes' : 'no';
}

function receiverConstraints(receiver: ConstructedReceiver, scopes: ScopeResolutionIndexes): Fit {
  const args: KnownTypeArgument[] = [];
  for (const raw of receiver.arguments) {
    const type = knownTypeArgument(raw, receiver.scope, scopes);
    if (!type) return 'unknown';
    args.push(type);
  }
  const fits = new Set(
    receiver.parts.flatMap(
      (part) =>
        invocationFacts(part, scopes)?.constraints?.map((c) => constraintFit(c, part, args)) ?? [
          'unknown' as const,
        ],
    ),
  );
  if (fits.has('no')) return 'no';
  return fits.has('unknown') ? 'unknown' : 'yes';
}

/** A failed type constraint invalidates the receiver before overload, delegate
 * or extension lookup, including calls with no arguments. */
export function rejectConstructedTypeConstraint(
  owner: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  const receiver = constructedMemberReceiver(owner, site, scopes);
  if (!receiver?.parts.some((part) => invocationFacts(part, scopes)?.constraints?.length))
    return undefined;
  return receiverConstraints(receiver, scopes) === 'no'
    ? { kind: 'inapplicable', detail: 'csharp-constructed-type-constraint', candidateIds: [] }
    : undefined;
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
  if (formal.mode || input.mode || formal.variadic) return undefined;
  if (input.type === 'default') return 'yes';
  if (input.type === 'null' && target.kind === 'parameter') return 'unknown';
  if (input.type === 'null') return target.kind === 'value' ? 'no' : 'yes';
  return knownTypeArgument(input.type, actualScope, scopes)?.identity === target.identity
    ? 'yes'
    : undefined;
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
  const type = index < 0 ? formal.type : receiver.arguments[index];
  const declaration = index < 0 ? declaringScope(owner) : receiver.scope;
  const target = type && declaration ? knownTypeArgument(type, declaration, scopes) : undefined;
  if (!target || !declaration) return index < 0 ? undefined : 'unknown';
  const input = args[0];
  const source = input.variable && findReceiverTypeBinding(caller, input.variable, scopes);
  const actualScope = source ? source.declaredAtScope : caller;
  if (index >= 0 && isCsharpReservedTypeKeyword(type))
    return matchExtensionArguments(args, [{ ...formal, type }], {
      caller: actualScope,
      declaration,
      scopes,
    }).fit;
  return (
    nominalInputFit(input, formal, target, actualScope, scopes) ??
    (index < 0 ? undefined : 'unknown')
  );
}
