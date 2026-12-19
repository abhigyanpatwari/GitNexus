import { makeScopeId, type Scope, type SymbolDefinition } from 'gitnexus-shared';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { indexAccessRoute } from '../../scope-resolution/passes/index-access.js';
import { simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { csharpFrameworkDelegateArity } from './accessor-unwrap.js';
import { csharpArityCompatibility } from './arity.js';
import { isCsharpReservedTypeKeyword } from './identifiers.js';
import { csharpIndexerBase } from './indexer-bases.js';

/** Primitive field annotations may be available only in the structural model.
 * Join to that model only when the class and its field are unambiguous. */
function structuralFieldType(
  owner: SymbolDefinition,
  name: string,
  model: SemanticModel,
): string | undefined {
  const simple = simpleQualifiedName(owner);
  if (!simple) return;
  const owners = model.symbols
    .lookupExactAll(owner.filePath, simple)
    .filter((entry) => entry.type === owner.type);
  if (owners.length !== 1) return;
  const fields = model.fields.lookupAllByOwner(owners[0].nodeId, name);
  if (fields.length === 1) return fields[0].declaredType;
}

function fieldType(
  owner: SymbolDefinition,
  field: SymbolDefinition,
  name: string,
  scope: Scope,
  model: SemanticModel,
): string | undefined {
  const binding = scope.typeBindings.get(name);
  return (
    field.declaredType ??
    binding?.declaredSpelling ??
    binding?.rawName ??
    structuralFieldType(owner, name, model)
  );
}

type Lookup = NonNullable<ScopeResolver['resolveReceiverMember']>;
function fieldRejectsCall(
  type: string | undefined,
  arity: number,
  scope: Scope,
  field: SymbolDefinition,
  indexes: Parameters<Lookup>[3],
): boolean {
  if (!type) return false;
  if (isCsharpReservedTypeKeyword(type.replace(/\?$/u, '').trimEnd())) return true;
  const route = indexAccessRoute(
    undefined,
    { inScope: scope.id, atRange: field.nameRange },
    indexes,
    { declaredAtScope: scope.id, lookupPosition: field.nameRange },
    undefined,
    true,
  );
  const required = csharpFrameworkDelegateArity(type, route);
  return required !== undefined && required !== arity;
}

function inheritedMember(
  owner: SymbolDefinition,
  name: string,
  indexes: Parameters<Lookup>[3],
  model: SemanticModel,
): boolean {
  return indexes.methodDispatch
    .mroFor(owner.nodeId)
    .some(
      (id) =>
        id !== owner.nodeId &&
        (model.methods.lookupAllByOwner(id, name).length > 0 ||
          model.fields.lookupAllByOwner(id, name).length > 0),
    );
}

/** A valid index does not establish that the selected member accepts this invocation. */
export const resolveCsharpIndexedInvocation: Lookup = (owner, name, site, indexes, model) => {
  if (!site.receiverChain || !owner.declarationRange || site.arity === undefined) return;
  const chain = decodeReceiverChain(site.receiverChain);
  if (chain?.truncated !== false || chain.steps.at(-1)?.kind !== 'index') return;
  const tree = indexes.scopeTree;
  const scope = tree.getScope(
    makeScopeId({ filePath: owner.filePath, range: owner.declarationRange, kind: 'Class' }),
  );
  if (!scope || csharpIndexerBase(scope, tree) == null) return;
  const methods = model.methods.lookupAllByOwner(owner.nodeId, name);
  const fields = model.fields.lookupAllByOwner(owner.nodeId, name);
  if (fields.length + methods.length !== 1) return;
  const member = methods[0] ?? fields[0];
  const incompatible = methods.length
    ? csharpArityCompatibility(member, site) === 'incompatible'
    : fieldRejectsCall(
        fieldType(owner, member, name, scope, model),
        site.arity,
        scope,
        member,
        indexes,
      );
  if (!incompatible) return;
  // A base or extension method may still apply. The selected local member
  // cannot accept this invocation, even when the ultimate target is unknown.
  const kind = inheritedMember(owner, name, indexes, model) ? 'unknown' : 'inapplicable';
  return { kind, candidateIds: [member.nodeId] };
};
