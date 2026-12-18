import type {
  MixedChainStep,
  ReferenceSite,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  findEnclosingClassDef,
  findReceiverTypeBinding,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { producerTypeRef } from '../../scope-resolution/passes/imported-return-types.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { actualArguments, matchExtensionArguments } from './extension-applicability.js';
import {
  extensionArguments,
  hasEnclosingInstance,
  invocationFacts,
  invocationTypeNames,
  valueTypeOf,
} from './extension-facts.js';
import { canonicalName } from './identifiers.js';
import { invocationHierarchy } from './invocation-hierarchy.js';
import { declaringScope, visibleFrom } from './invocation-members.js';

interface TypeArgument {
  type: string;
  scope: ScopeId;
}

export interface ConstructedReceiver {
  parts: readonly SymbolDefinition[];
  qualifier?: 'type' | 'type-or-value';
  arguments: readonly TypeArgument[];
  /** Present only after a member's result used its owner's type parameter. */
  substitutedType?: string;
}

interface Member {
  declaration: SymbolDefinition;
  owner: SymbolDefinition;
  scope: ScopeId;
}

type Context = { site: ReferenceSite; scopes: ScopeResolutionIndexes };
type MemberStep = Extract<MixedChainStep, { kind: 'call' | 'field' }> & { position: number };
type Substitution = { owner: SymbolDefinition; receiver: ConstructedReceiver };

function scopedArgument(
  type: string,
  scope: ScopeId | undefined,
  parent?: Substitution,
): TypeArgument | undefined {
  const index =
    parent?.owner.typeParameters?.findIndex((p) => canonicalName(p.name) === canonicalName(type)) ??
    -1;
  if (index < 0) return scope === undefined ? undefined : { type, scope };
  return parent?.receiver.arguments[index];
}

// A member declared as T is read in the scope that supplied T. The caller
// can have an alias or a different type with the same simple name.
function substitutedReceiver(
  argument: TypeArgument,
  annotated: boolean,
  scopes: ScopeResolutionIndexes,
): ConstructedReceiver | undefined {
  const source = scopes.scopeTree.getScope(argument.scope)?.filePath;
  if (
    !source ||
    invocationTypeNames(scopes)?.typeParameterAt(source, argument.scope, argument.type)
  )
    return;
  const type = annotated && !argument.type.endsWith('?') ? argument.type + '?' : argument.type;
  const value = writtenReceiver(type, argument.scope, scopes);
  return value && { ...value, substitutedType: type };
}

function writtenReceiver(
  raw: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
  parent?: Substitution,
): ConstructedReceiver | undefined {
  const file = scopes.scopeTree.getScope(scope)?.filePath;
  if (!file) return undefined;
  const spelling = withoutTypeComments(raw).trim();
  const annotated = spelling.endsWith('?');
  const underlying = annotated ? spelling.slice(0, -1).trimEnd() : spelling;
  const argument = parent && scopedArgument(underlying, undefined, parent);
  if (argument) return substitutedReceiver(argument, annotated, scopes);
  const names = invocationTypeNames(scopes);
  const args = typeApplicationArguments(underlying);
  const parts = args
    ? names?.constructedPartsAt(file, scope, underlying)
    : names?.sourcePartsAt(file, scope, underlying);
  if (!parts?.length) return undefined;
  // A nullable reference annotation preserves the receiver. Nullable<T> does not.
  if (
    annotated &&
    parts.some(
      (part) =>
        !['Class', 'Record', 'Interface', 'Delegate'].includes(part.type) ||
        valueTypeOf(part, scopes) !== undefined,
    )
  )
    return undefined;
  const values: TypeArgument[] = [];
  for (const arg of args ?? []) {
    const value = scopedArgument(arg, scope, parent);
    if (!value) return undefined;
    values.push(value);
  }
  return {
    parts,
    arguments: values,
    substitutedType: parent?.receiver.substitutedType && spelling,
  };
}

function fromBinding(binding: TypeRef | undefined, scopes: ScopeResolutionIndexes) {
  return (
    binding &&
    writtenReceiver(binding.declaredSpelling ?? binding.rawName, binding.declaredAtScope, scopes)
  );
}

function namedRoot(name: string, { site, scopes }: Context): ConstructedReceiver | undefined {
  const options = { position: site.atRange, purpose: 'value' } as const;
  const binding = findReceiverTypeBinding(site.inScope, name, scopes, options);
  if (binding) {
    if (binding.source === 'return-annotation') return undefined;
    const value = fromBinding(binding, scopes);
    if (!value || value.parts.some((part) => part.typeParameters?.length)) return value;
    // A simple name denoting both a value and its own type permits either
    // static or instance member access (C# §12.8.7.2).
    const type = writtenReceiver(name, site.inScope, scopes);
    return type?.parts.some((part) => value.parts.some((v) => v.nodeId === part.nodeId))
      ? { ...value, qualifier: 'type-or-value' }
      : value;
  }
  const type = writtenReceiver(name, site.inScope, scopes);
  if (!type?.parts.length) return undefined;
  const claim = lookupNameClaim(site.inScope, name, scopes, options);
  if (
    claim.status === 'blocked' ||
    claim.bindings.some((b) => !type.parts.some((part) => part.nodeId === b.def.nodeId))
  )
    return undefined;
  return { ...type, qualifier: 'type' };
}

function rootReceiver(name: string, ctx: Context): ConstructedReceiver | undefined {
  const { site, scopes } = ctx;
  if (name !== 'this') return namedRoot(name, ctx);
  const self = findEnclosingClassDef(site.inScope, scopes);
  const scope = self && declaringScope(self);
  if (!self || !scope || !hasEnclosingInstance(site, scopes)) return undefined;
  const parts = invocationTypeNames(scopes)?.parts(self);
  return (
    parts && { parts, arguments: self.typeParameters?.map((p) => ({ type: p.name, scope })) ?? [] }
  );
}

function ownedMembers(
  owner: SymbolDefinition,
  name: string,
  scopes: ScopeResolutionIndexes,
): Member[] {
  const scope = declaringScope(owner);
  if (!scope) return [];
  const bindings = scopes.scopeTree.getScope(scope)?.bindings.get(name);
  return (
    bindings
      ?.filter((b) => b.def.ownerId === owner.nodeId)
      .map((b) => ({ declaration: b.def, owner, scope })) ?? []
  );
}

const callsByStart = new WeakMap<ScopeResolutionIndexes, Map<string, ReferenceSite[]>>();

function callKey(site: ReferenceSite, name: string): string {
  return [site.inScope, site.atRange.startLine, site.atRange.startCol, name].join(':');
}

// Repeated calls can share the starting position and name. The receiver of
// each inner call must contain exactly the steps preceding this invocation.
function matchesPrefix(site: ReferenceSite, position: number): boolean {
  if (!site.receiverChain) return position === 0;
  const prefix = decodeReceiverChain(site.receiverChain);
  return prefix?.truncated === false && prefix.steps.length === position;
}

function nestedCall(step: MemberStep, ctx: Context): ReferenceSite | undefined {
  let index = callsByStart.get(ctx.scopes);
  if (!index) {
    index = new Map<string, ReferenceSite[]>();
    for (const site of ctx.scopes.referenceSites) {
      if (site.kind !== 'call') continue;
      const key = callKey(site, site.name);
      const bucket = index.get(key);
      if (bucket) bucket.push(site);
      else index.set(key, [site]);
    }
    callsByStart.set(ctx.scopes, index);
  }
  const end = ctx.site.atRange;
  const inner = index
    .get(callKey(ctx.site, step.name))
    ?.filter((site) => matchesPrefix(site, step.position))
    .filter(
      ({ atRange }) =>
        atRange.endLine < end.endLine ||
        (atRange.endLine === end.endLine && atRange.endCol < end.endCol),
    );
  return inner?.length === 1 ? inner[0] : undefined;
}

function returnSpelling(member: Member, step: MemberStep, ctx: Context): string | undefined {
  const { declaration, scope } = member;
  const facts = invocationFacts(declaration, ctx.scopes);
  if (step.kind === 'field') return declaration.type === 'Property' ? facts?.type : undefined;
  if (declaration.type !== 'Method' || declaration.typeParameters?.length || !facts?.parameters)
    return undefined;
  const inner = nestedCall(step, ctx);
  if (!inner || inner.typeArguments?.length) return undefined;
  const path = ctx.scopes.scopeTree.getScope(inner.inScope)?.filePath;
  const inputs = inner.arity === 0 ? [] : path && extensionArguments(ctx.scopes, path, inner);
  if (!inputs) return undefined;
  const fit = matchExtensionArguments(
    actualArguments(inputs, inner.inScope, ctx.scopes),
    facts.parameters,
    {
      caller: inner.inScope,
      declaration: scope,
      scopes: ctx.scopes,
      argumentShapes: inner.argumentTypeClasses,
    },
  );
  if (fit.fit !== 'yes') return undefined;
  const result = producerTypeRef(declaration.nodeId, ctx.scopes);
  return result?.source === 'return-annotation'
    ? (result.declaredSpelling ?? result.rawName)
    : declaration.returnType;
}

function memberReceiver(
  member: Member,
  parent: ConstructedReceiver,
  step: MemberStep,
  ctx: Context,
): ConstructedReceiver | undefined {
  const facts = invocationFacts(member.declaration, ctx.scopes);
  if (
    !facts?.visibility ||
    facts.static === undefined ||
    (parent.qualifier !== 'type-or-value' && facts.static !== (parent.qualifier === 'type')) ||
    facts.explicitInterface ||
    facts.event ||
    facts.getter === null
  )
    return undefined;
  const access = { ...ctx, hierarchy: invocationHierarchy(parent.parts[0], ctx.scopes) };
  if (
    !visibleFrom(facts.visibility, member.owner, access) ||
    !visibleFrom(facts.getter, member.owner, access)
  )
    return undefined;
  const type = returnSpelling(member, step, ctx);
  if (!type) return undefined;
  // An inherited generic base can remap its type arguments. Its declaration's
  // parameters cannot be substituted positionally from the derived type.
  if (
    member.owner.typeParameters?.length &&
    !parent.parts.some((part) => part.nodeId === member.owner.nodeId)
  )
    return undefined;
  return writtenReceiver(type, member.scope, ctx.scopes, { owner: member.owner, receiver: parent });
}

function followMember(parent: ConstructedReceiver, step: MemberStep, ctx: Context) {
  const first = parent.parts[0];
  if (!first) return undefined;
  for (const level of invocationHierarchy(first, ctx.scopes).levels) {
    const declarations = level.flatMap((part) => ownedMembers(part, step.name, ctx.scopes));
    if (declarations.length)
      return declarations.length === 1
        ? memberReceiver(declarations[0], parent, step, ctx)
        : undefined;
  }
  return undefined;
}

export function constructedReceiverAt(
  ctx: Context,
  valid: (receiver: ConstructedReceiver) => boolean,
): ConstructedReceiver | null | undefined {
  const { site, scopes } = ctx;
  const name = site.explicitReceiver?.name;
  if (!name) return undefined;
  if (!site.receiverChain) {
    const binding = findReceiverTypeBinding(site.inScope, name, scopes, {
      position: site.atRange,
      purpose: 'value',
    });
    const raw = binding?.declaredSpelling ?? binding?.rawName;
    return binding && raw?.includes('<')
      ? writtenReceiver(raw, binding.declaredAtScope, scopes)
      : undefined;
  }
  const chain = decodeReceiverChain(site.receiverChain);
  if (!chain || chain.truncated) return null;
  let receiver = rootReceiver(chain.baseReceiverName, ctx);
  for (const [position, step] of chain.steps.entries()) {
    if (!receiver || (step.kind !== 'field' && step.kind !== 'call') || !valid(receiver))
      return null;
    receiver = followMember(receiver, { ...step, position }, ctx);
  }
  return receiver ?? null;
}
