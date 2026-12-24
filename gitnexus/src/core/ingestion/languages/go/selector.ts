import type { ReferenceSite, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import type { WorkspaceResolutionIndex } from '../../scope-resolution/workspace-index.js';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import {
  findClassBindingInScope,
  findReceiverTypeBinding,
} from '../../scope-resolution/scope/walkers.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { goEmbedsPointer, goValueMethodSetContains } from './interface-impls.js';
import { selectGoName } from './index-scalar.js';
import { isGoPredeclaredScalar } from './basic-types.js';
import {
  goIndexedElementType,
  goPointerBaseType,
  goQualifiedTypeLookupSpelling,
  normalizeGoReturnType,
} from './interpret.js';
import { isExportedGoName } from './name-fallback-visibility.js';
import { sameGoPackage } from './package-siblings.js';

const directBases = new WeakMap<SymbolDefinition, readonly string[]>();
const fieldScopes = new WeakMap<
  ScopeResolutionIndexes,
  WorkspaceResolutionIndex['classScopeByDefId']
>();

export function recordGoFieldScopes(
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
): void {
  fieldScopes.set(scopes, index.classScopeByDefId);
}

/** Preserve direct embedding paths as well as the flattened dispatch order.
 * Selectors at equal depth conflict, including paths to the same declaration. */
export const buildGoMro: ScopeResolver['buildMro'] = (graph, files, lookup) => {
  const bases = new Map<string, readonly string[]>();
  const order = buildMro(graph, files, lookup, (id, parents, all) => {
    if (parents.length > 0) bases.set(id, parents);
    return defaultLinearize(id, parents, all);
  });
  for (const file of files) {
    for (const def of file.localDefs) {
      const parents = bases.get(def.nodeId);
      if (parents) directBases.set(def, parents);
      else directBases.delete(def);
    }
  }
  return order;
};

interface EmbeddingPath {
  readonly paths: number;
  readonly indirect: boolean;
}

type Level = ReadonlyMap<SymbolDefinition, EmbeddingPath>;

function nextEmbeddingLevel(
  level: Level,
  seen: Set<string>,
  scopes: ScopeResolutionIndexes,
): Level {
  const next = new Map<SymbolDefinition, EmbeddingPath>();
  for (const def of level.keys()) seen.add(def.nodeId);
  for (const [def, path] of level) {
    for (const id of directBases.get(def) ?? []) {
      if (seen.has(id)) continue;
      // buildMro keeps only parent IDs from the workspace's parsed definitions.
      const base = scopes.defs.get(id);
      next.set(base, {
        paths: Math.min(2, (next.get(base)?.paths ?? 0) + path.paths),
        indirect: path.indirect || goEmbedsPointer(scopes, def.nodeId, id),
      });
    }
  }
  return next;
}

interface Selection extends EmbeddingPath {
  readonly definition: SymbolDefinition;
}

function membersAtLevel(level: Level, name: string, model: SemanticModel): Selection[] {
  const members: Selection[] = [];
  for (const [owner, path] of level) {
    const methods = model.methods.lookupAllByOwner(owner.nodeId, name);
    const fields = model.fields.lookupAllByOwner(owner.nodeId, name);
    for (const definition of [...methods, ...fields]) members.push({ definition, ...path });
  }
  return members;
}

function nearestMembers(
  owner: SymbolDefinition,
  name: string,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): Selection[] {
  let level: Level = new Map([[owner, { paths: 1, indirect: false }]]);
  const seen = new Set<string>();
  while (level.size > 0) {
    const matches = membersAtLevel(level, name, model);
    if (matches.length > 0) return matches;
    level = nextEmbeddingLevel(level, seen, scopes);
  }
  return [];
}

function selectionRejection(
  matches: Selection[],
  name: string,
  file: string,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  const selected = matches[0];
  if (!selected) return undefined;
  const candidateIds = matches.map(({ definition }) => definition.nodeId);
  if (matches.length > 1 || selected.paths > 1) {
    return {
      kind: 'inapplicable',
      candidateIds,
      detail: 'ambiguous selector at the same embedding depth',
    };
  }
  if (!isExportedGoName(name) && !sameGoPackage(file, selected.definition.filePath, scopes)) {
    return {
      kind: 'inapplicable',
      candidateIds,
      detail: 'unexported selector from another package',
    };
  }
  return undefined;
}

function ownerOf(binding: TypeRef, scopes: ScopeResolutionIndexes): SymbolDefinition | undefined {
  const qualified = goQualifiedTypeLookupSpelling(binding, scopes);
  if (qualified === null) return undefined;
  const scope = typeof qualified === 'object' ? qualified.scope : binding.declaredAtScope;
  const spelling =
    typeof qualified === 'object' ? qualified.spelling : (qualified ?? binding.rawName);
  return findClassBindingInScope(scope, spelling, scopes, goPointerBaseType, {
    purpose: 'type',
    position: binding.lookupPosition,
  });
}

/** A type alias hides homonyms without owning a method set. Only a chain
 * of exact, simple type declarations can supply a receiver through it. */
export const goAliasReceiverOwner: NonNullable<ScopeResolver['selectReceiverTypeOwner']> = (
  receiver,
  _site,
  scopes,
) => {
  // A typed integer index cannot borrow methods from a package that
  // happens to declare its own int.
  if (isGoPredeclaredScalar(receiver, scopes)) return null;
  const spelling = receiver.declaredSpelling ?? receiver.rawName;
  if (spelling !== receiver.rawName || !/^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(spelling)) return;
  let selected = selectGoName(
    spelling,
    { scope: receiver.declaredAtScope, position: receiver.lookupPosition },
    scopes,
    'type',
  );
  if (!selected || selected === 'predeclared' || selected.def.type !== 'TypeAlias') return;
  const seen = new Set<SymbolDefinition>();
  while (selected && selected !== 'predeclared' && selected.def.type === 'TypeAlias') {
    const { def, scope } = selected;
    if (seen.has(def) || !def.declaredType) return null;
    seen.add(def);
    selected = selectGoName(def.declaredType, { scope, position: def.nameRange }, scopes, 'type');
  }
  if (!selected || selected === 'predeclared') return null;
  return ['Class', 'Struct', 'Interface'].includes(selected.def.type) ? selected.def : null;
};

/** A bound method value selects one accessible declaration, just like a call. */
export function goMethodValue(
  binding: TypeRef,
  name: string,
  file: string,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): SymbolDefinition | undefined {
  const owner = ownerOf(binding, scopes);
  if (!owner) return undefined;
  const matches = nearestMembers(owner, name, scopes, model);
  if (selectionRejection(matches, name, file, scopes)) return undefined;
  const method = matches[0]?.definition;
  return method?.type === 'Method' ? method : undefined;
}

function fieldPath(site: ReferenceSite, scopes: ScopeResolutionIndexes) {
  const chain = decodeReceiverChain(site.receiverChain);
  if (chain?.truncated) return undefined;
  if (chain) {
    const fields: string[] = [];
    for (const step of chain.steps) {
      if (step.kind !== 'field') break;
      fields.push(step.name);
    }
    return { base: chain.baseReceiverName, fields, scope: site.inScope, position: site.atRange };
  }
  const name = site.explicitReceiver.name;
  const alias = findReceiverTypeBinding(site.inScope, name, scopes, { position: site.atRange });
  if (alias?.source !== 'assignment-inferred' || !alias.rawName.includes('.')) return undefined;
  const [base, ...fields] = alias.rawName.split('.');
  return { base, fields, scope: alias.declaredAtScope, position: alias.lookupPosition };
}

/** A receiver folded through an ambiguous or inaccessible field has no method
 * set. Check the original path even when a short variable holds its result. */
function rejectedFieldReceiver(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
  file: string,
): ReceiverMemberResolution | undefined {
  const path = fieldPath(site, scopes);
  if (!path?.base || !path.fields.length) return undefined;
  let ref = findReceiverTypeBinding(path.scope, path.base, scopes, { position: path.position });
  for (const name of path.fields) {
    const owner = ref && ownerOf(ref, scopes);
    if (!owner) break;
    const matches = nearestMembers(owner, name, scopes, model);
    const invalid = selectionRejection(matches, name, file, scopes);
    if (invalid) return invalid;
    const selected = matches[0]?.definition;
    if (!selected) break;
    if (selected.type === 'Method') {
      return {
        kind: 'inapplicable',
        candidateIds: [selected.nodeId],
        detail: 'method value has no methods',
      };
    }
    // Both member tables register their declarations by owner ID.
    ref = fieldScopes.get(scopes)?.get(selected.ownerId)?.typeBindings.get(name);
  }
  return undefined;
}

interface ReceiverAddress {
  readonly binding: TypeRef;
  readonly lacksAddress: boolean;
}

function indexedAddress(current: ReceiverAddress): ReceiverAddress | undefined {
  const { binding, lacksAddress } = current;
  const spelling = (binding.declaredSpelling ?? binding.rawName).trim();
  const element = goIndexedElementType(spelling);
  if (!element) return undefined;
  // Slice elements are addressable. Array elements inherit the array's addressability.
  const inheritsAddress = spelling.startsWith('[') && !/^\[\s*\]/.test(spelling);
  // goIndexedElementType has already validated the complete map spelling, including comments.
  const unaddressable = spelling.startsWith('map') || (inheritsAddress && lacksAddress);
  return {
    binding: { ...binding, rawName: normalizeGoReturnType(element), declaredSpelling: element },
    lacksAddress: unaddressable && !element.startsWith('*'),
  };
}

function fieldAddress(
  current: ReceiverAddress,
  name: string,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverAddress | undefined {
  const owner = ownerOf(current.binding, scopes);
  if (!owner) return undefined;
  const [field, other] = nearestMembers(owner, name, scopes, model);
  if (!field || other || field.paths > 1 || field.definition.type !== 'Property') return undefined;
  const fieldOwner = field.definition.ownerId;
  const binding = fieldOwner && fieldScopes.get(scopes)?.get(fieldOwner)?.typeBindings.get(name);
  if (!binding) return undefined;
  // An explicit pointer field and a promotion through an embedded pointer both supply a dereference.
  const spelling = (binding.declaredSpelling ?? binding.rawName).trimStart();
  const pointer = goPointerBaseType(spelling) !== undefined;
  return { binding, lacksAddress: current.lacksAddress && !field.indirect && !pointer };
}

/** Function results start as temporary values. Indexing a slice or a
 * pointer to an array can supply an address even when its source cannot. */
export function projectGoIndexedResult(binding: TypeRef, depth: number) {
  // A returned pointer already supplies the indirection for pointer methods.
  // Only a non-pointer temporary needs an implicit address that Go cannot take.
  const pointer = (binding.declaredSpelling ?? binding.rawName).trimStart().startsWith('*');
  let result: ReceiverAddress | undefined = { binding, lacksAddress: !pointer };
  for (let i = 0; i < depth && result; i++) result = indexedAddress(result);
  if (!result) return undefined;
  return {
    spelling: result.binding.declaredSpelling ?? result.binding.rawName,
    addressable: !result.lacksAddress,
  };
}

function mapElementLacksAddress(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): boolean {
  const chain = decodeReceiverChain(site.receiverChain);
  if (chain?.truncated !== false || !chain.steps.some((step) => step.kind === 'index'))
    return false;
  const binding = findReceiverTypeBinding(site.inScope, chain.baseReceiverName, scopes, {
    position: site.atRange,
  });
  if (!binding) return false;
  let current: ReceiverAddress | undefined = { binding, lacksAddress: false };
  for (const step of chain.steps) {
    if (step.kind === 'index') current = indexedAddress(current);
    else if (step.kind === 'field') current = fieldAddress(current, step.name, scopes, model);
    else return false;
    if (!current) return false;
  }
  return current.lacksAddress;
}

/** A terminal negative answer stops the ordinary flattened-MRO fallback.
 * Positive selection still uses the shared method/field emitter and arity checks. */
export const resolveGoMember: NonNullable<ScopeResolver['resolveReceiverMember']> = (
  owner,
  name,
  site,
  scopes,
  model,
) => {
  const file = scopes.scopeTree.getScope(site.inScope).filePath;
  const rejected = rejectedFieldReceiver(site, scopes, model, file);
  if (rejected) return rejected;
  const matches = nearestMembers(owner, name, scopes, model);
  const invalid = selectionRejection(matches, name, file, scopes);
  if (invalid) return invalid;
  const def = matches[0]?.definition;
  if (
    def &&
    'goReceiverKind' in def &&
    def.goReceiverKind === 'pointer' &&
    (site.explicitReceiver?.addressable === false || mapElementLacksAddress(site, scopes, model)) &&
    (def.ownerId === owner.nodeId || goValueMethodSetContains(scopes, owner, def) === false)
  ) {
    return {
      kind: 'inapplicable',
      candidateIds: [def.nodeId],
      detail:
        site.explicitReceiver?.addressable === false
          ? 'receiver is not addressable'
          : 'map element is not addressable',
    };
  }
  return undefined;
};
