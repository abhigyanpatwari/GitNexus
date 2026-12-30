import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import { makeScopeId, nameClaimsFor } from 'gitnexus-shared';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import { immutableAliasTarget, literalValueKey } from './callable-aliases.js';
import type {
  BindingRef,
  ParsedFile,
  Range,
  ReferenceSite,
  Scope,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import {
  bindsTypeParameter,
  claimedClassValue,
  findClassBindingInScope,
  findReceiverTypeBinding,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { declarationScope } from './module-kind.js';
import {
  constructorEvidence,
  constructedResult,
  contractDeclaration,
  importedMember,
  privateMemberOwner,
  projectedOwner,
} from './type-projections.js';
import { INTERSECTION_LIMIT, projectionDeclarations } from './projection-declarations.js';
import { unionDeclarations } from './union-receiver.js';
import {
  isNamedType,
  nonNullableArms,
  tsAppliedName,
  tsQualifiedTypeLookupSpelling,
} from './interpret.js';
import {
  declaredNamespaceClass,
  publishedImportMember,
  publishedNamespaceMember,
  publishedTypeMember,
} from '../../scope-resolution/scope/published-namespace-member.js';
import { classValue } from './global-declarations.js';
import { isChangedModuleValue } from './module-exports.js';

/** Classes and interfaces both use class scopes. Neither escapes its enclosing block. */
function hiddenLocalClass(
  owner: SymbolDefinition,
  at: ScopeId,
  indexes: ScopeResolutionIndexes,
  site?: ReferenceSite,
) {
  if ((owner.type !== 'Class' && owner.type !== 'Interface') || !owner.declarationRange)
    return false;
  const parent = indexes.scopeTree.getParent(
    makeScopeId({ filePath: owner.filePath, range: owner.declarationRange, kind: 'Class' }),
  );
  if (parent?.kind !== 'Function' && parent?.kind !== 'Block') return false;
  if (at !== parent.id && !indexes.scopeTree.getAncestors(at).includes(parent.id)) return true;
  if (!site?.explicitReceiver?.name) return false;
  // A parameter can see a class declared in an enclosing scope. A class in
  // its own function body cannot supply the missing type, even in a closure.
  const { typeBinding } = lookupNameClaim(at, site.explicitReceiver.name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  return (
    typeBinding?.source === 'parameter-annotation' &&
    typeBinding.rawName === owner.qualifiedName &&
    typeBinding.declaredAtScope !== parent.id &&
    !indexes.scopeTree.getAncestors(typeBinding.declaredAtScope).includes(parent.id)
  );
}

/** A signature sees the other parameters and a named function expression.
 * A declaration in the body cannot shadow the value in a parameter's query. */
function parameterQueryScope(scope: Scope, at: Range, query?: string) {
  if (!query || !scope.parent || scope.kind !== 'Function') return scope.id;
  const local = nameClaimsFor(scope, query.split('.', 1)[0]);
  const bodyOnly =
    local.length &&
    local.every(
      ({ isParameter, range }) =>
        !isParameter &&
        (range.startLine > at.endLine ||
          (range.startLine === at.endLine && range.startCol >= at.endCol)),
    );
  return bodyOnly ? scope.parent : scope.id;
}

/** Register a class value at its immutable initializer. The lexical claim
 * selects that value for constructions and static access, even when an
 * unrelated declaration supplies a type under the same name. */
export function bindConstructorAliases(
  file: ParsedFile,
  aliases: Record<string, string>,
  indexes: ScopeResolutionIndexes,
) {
  function aliasOwner(scope: Scope, name: string, binding: TypeRef, range: Range) {
    if (binding.source === 'assignment-inferred' && !aliases[sourceRangeKey(range)]) {
      bindQueryInstance(scope, name, binding, indexes);
      return;
    }
    const query = binding.source === 'parameter-annotation' && binding.lookupPurpose === 'value';
    if (query) {
      const imported = declarationScope(file.captureSideChannel)?.projections?.[
        range.startLine + ':' + range.startCol
      ];
      if (imported?.kind === 'import') return importedMember(imported, scope.id, indexes);
    }
    const start = query
      ? parameterQueryScope(scope, range, aliases[sourceRangeKey(range)])
      : scope.id;
    const target = immutableAliasTarget(start, range, indexes, file.filePath, aliases);
    if (!target) return;
    return 'qualified' in target
      ? qualifiedConstructorOwner(target.qualified, target.scope, indexes, target.at, file)
      : soleBindingDefinition(target.bindings);
  }

  const additions = indexes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
  for (const scope of file.scopes) {
    for (const [name, binding] of scope.typeBindings) {
      const range = binding.bindingRange;
      if (
        !range ||
        (binding.source !== 'assignment-inferred' && binding.source !== 'parameter-annotation')
      )
        continue;
      const def = aliasOwner(scope, name, binding, range);
      if (def?.type !== 'Class') continue;
      const bucket = additions.get(scope.id) ?? new Map<string, BindingRef[]>();
      if (bucket.has(name)) continue;
      bucket.set(name, [{ def, origin: 'local', declarationRange: range }]);
      additions.set(scope.id, bucket);
    }
  }
}

export function namespaceSource(
  root: ReturnType<typeof lookupNameClaim>,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
) {
  const source = immutableValueSource(root, file, indexes);
  if (source && !('qualified' in source)) return source;
}

export function immutableValueSource(
  root: ReturnType<typeof lookupNameClaim>,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
) {
  const range = root.typeBinding?.bindingRange;
  if (
    !range ||
    root.typeBinding?.source !== 'assignment-inferred' ||
    root.scope?.filePath !== file.filePath
  )
    return root;
  const aliases = declarationScope(file.captureSideChannel)?.valueAliases;
  if (!aliases) return root;
  return immutableAliasTarget(root.scope.id, range, indexes, file.filePath, aliases);
}

/** For a copied member, require a class published by the namespace at the
 * initializer. A getter or mutable field cannot establish this identity. */
export function publishedClassValue(
  scope: ScopeId,
  path: string,
  indexes: ScopeResolutionIndexes,
  position?: TypeRef['lookupPosition'],
) {
  const dot = path.indexOf('.');
  if (dot < 0) return classValue(scope, path, indexes, position);
  const root = lookupNameClaim(scope, path.slice(0, dot), indexes, { purpose: 'value', position });
  if (root.status === 'blocked') return;
  const key = path.slice(dot + 1);
  const direct = key.includes('.') ? undefined : publishedImportMember(root, key, indexes, 'value');
  const target =
    direct === undefined
      ? publishedNamespaceMember(root.bindings, key.split('.'), indexes, 'value', root.imports)?.def
      : direct;
  return target?.type === 'Class' ? target : undefined;
}

function copiedNamespaceClass(
  claim: ReturnType<typeof lookupNameClaim>,
  name: string,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
) {
  const source = namespaceSource(claim, file, indexes);
  if (!source || source === claim) return;
  const member = publishedImportMember(source, name, indexes, 'value');
  return member?.type === 'Class' && !isChangedModuleValue(member) ? member : undefined;
}

/** Resolve a constructor on a private object or a copied module namespace.
 * Both forms use the source declaration, even when a nearer name hides it. */
export function literalConstructorOwner(
  path: string,
  scope: ScopeId,
  indexes: ScopeResolutionIndexes,
  position: Pick<Range, 'startLine' | 'startCol'> | undefined,
  file: ParsedFile,
  rootClaim?: ReturnType<typeof lookupNameClaim>,
) {
  const facts = declarationScope(file.captureSideChannel);
  if (!facts?.literalValues && !facts?.valueAliases) return;
  const dot = path.indexOf('.');
  if (dot <= 0 || path.includes('.', dot + 1)) return;
  const claim =
    rootClaim ??
    lookupNameClaim(scope, path.slice(0, dot), indexes, { purpose: 'value', position });
  if (claim.status === 'blocked' || !claim.scope) return;
  if (claim.typeBinding) return copiedNamespaceClass(claim, path.slice(dot + 1), file, indexes);
  if (!facts.literalValues) return;
  const object = soleBindingDefinition(claim.bindings);
  if (!object?.freshObject || !object.nameRange || object.filePath !== file.filePath) return;
  const name = facts.literalValues[literalValueKey(object.nameRange, path.slice(dot + 1))];
  if (!name) return;
  if (name.includes('.'))
    return publishedClassValue(claim.scope.id, name, indexes, object.nameRange);
  const value = lookupNameClaim(claim.scope.id, name, indexes, {
    purpose: 'value',
    position: object.nameRange,
  });
  if (value.status === 'blocked') return;
  const source = value.typeBinding?.bindingRange;
  const original =
    facts.valueAliases && source && value.scope?.filePath === file.filePath
      ? immutableAliasTarget(value.scope.id, source, indexes, file.filePath, facts.valueAliases)
      : undefined;
  const sourceValue = original ?? value;
  if ('qualified' in sourceValue)
    return publishedClassValue(sourceValue.scope, sourceValue.qualified, indexes, sourceValue.at);
  const target = soleBindingDefinition(sourceValue.bindings);
  return target?.type === 'Class' ? target : undefined;
}

function qualifiedConstructorOwner(
  path: string,
  scope: ScopeId,
  indexes: ScopeResolutionIndexes,
  position: ReferenceSite['atRange'],
  file: ParsedFile,
) {
  const published = declaredNamespaceClass(path, scope, indexes, position);
  if (published !== undefined) return published?.type === 'Class' ? published : undefined;
  // A named import can acquire a type-only namespace through a re-export.
  // Its target file supplies annotations but cannot supply a constructor.
  const root = path.slice(0, path.indexOf('.'));
  const claim = lookupNameClaim(scope, root, indexes, { purpose: 'value', position });
  if (claim.imports.some((edge) => edge.kind === 'namespace' && edge.typeOnly)) return;
  const literal = literalConstructorOwner(path, scope, indexes, position, file, claim);
  if (literal) return literal;
  const owner = findClassBindingInScope(scope, path, indexes, undefined, {
    purpose: 'value',
    position,
    uniqueQualifiedNameFallback: false,
  });
  if (owner?.type === 'Class') return owner;
}

/** Keep source sites only. A new run must resolve imports and declarations again. */
const constructionSources = new WeakMap<ReferenceSite, ReferenceSite>();

export function indexConstructorSources(
  sources: Readonly<Record<string, string>>,
  constructors: ReadonlyMap<string, ReferenceSite>,
) {
  for (const key in sources) {
    const outer = constructors.get(key);
    const inner = constructors.get(sources[key]);
    if (outer && inner) constructionSources.set(outer, inner);
  }
}

/** Type parameters shadow types only. In a construction, consult the
 * independently claimed value rather than the parameter's bound. */
export function constructorValue(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined | null {
  const source = constructionSources.get(site);
  if (source) {
    const claim = lookupNameClaim(source.inScope, source.name, scopes, {
      purpose: 'value',
      position: source.atRange,
    });
    if (claim.status !== 'resolved' || claim.typeBinding) return null;
    const factory = soleBindingDefinition(claim.bindings);
    return factory?.type === 'Class' ? (constructedResult(factory, scopes) ?? null) : null;
  }
  // Type parameters affect bare names only. A.B uses A's value binding.
  if (site.rawQualifiedName?.includes('.'))
    return isNamedType(site.rawQualifiedName) ? undefined : null;
  return constructedBinding(site.inScope, site.name, site.atRange, scopes);
}

export function constructedBinding(
  scope: ScopeId,
  name: string,
  position: TypeRef['lookupPosition'],
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined | null {
  if (!bindsTypeParameter(scope, name, scopes)) return;
  return classValue(scope, name, scopes, position) ?? null;
}

// A type query may refer to an erased import. Never cross a local value
// shadow to recover that declaration, or use it as an executable target.
function importedQueryClass(type: TypeRef, indexes: ScopeResolutionIndexes) {
  const { declaredAtScope: scope, lookupPosition: position, rawName } = type;
  const [root, ...members] = rawName.split('.');
  const imported = lookupNameClaim(scope, root, indexes, { purpose: 'type', position });
  if (!imported.imports.some((edge) => edge.typeOnly)) return;
  const visible = lookupNameClaim(scope, root, indexes, { purpose: 'value', position });
  if (visible.scope !== imported.scope || visible.status !== 'blocked') return;
  const target = members.length
    ? publishedTypeMember(imported, members, indexes)
    : soleBindingDefinition(imported.bindings);
  return target?.type === 'Class' ? target : undefined;
}

function bindQueryInstance(
  scope: Scope,
  name: string,
  binding: TypeRef,
  indexes: ScopeResolutionIndexes,
) {
  const query = binding.declaredSpelling;
  if (!query?.startsWith('typeof ')) return;
  const owner = publishedClassValue(
    binding.declaredAtScope,
    binding.rawName,
    indexes,
    binding.lookupPosition,
  );
  if (!owner && !importedQueryClass(binding, indexes)) return;
  const types = scope.typeBindings as Map<string, TypeRef>;
  types.set(name, {
    ...binding,
    rawName: binding.rawName.slice(binding.rawName.lastIndexOf('.') + 1),
    declaredSpelling: query.slice('typeof '.length),
    lookupPurpose: owner ? 'value' : 'type',
    source: owner ? 'constructor-inferred' : binding.source,
  });
}

export function declaredConstructorReceiver(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  if (!site.rawQualifiedName && !constructionSources.has(site))
    return declaredConstruction(site.inScope, site.name, site.atRange, indexes);
}

/** Preserve the initializer's class for the construction itself. A user of
 * the resulting instance sees the alias's declared signature. */
export function declaredConstruction(
  scope: ScopeId,
  name: string,
  position: TypeRef['lookupPosition'],
  indexes: ScopeResolutionIndexes,
) {
  const file = indexes.scopeTree.getScope(scope)?.filePath;
  if (!file || !projectionDeclarations(indexes)?.get(file)?.valueAliases) return;
  const claim = lookupNameClaim(scope, name, indexes, { purpose: 'value', position });
  const type = claim.typeBinding;
  if (type?.source !== 'assignment-inferred' || !type.declaredSpelling?.startsWith('typeof '))
    return;
  if (!claimedClassValue(claim, name, indexes)) return;
  return (
    publishedClassValue(type.declaredAtScope, type.rawName, indexes, type.lookupPosition) ??
    importedQueryClass(type, indexes) ??
    null
  );
}

/** A qualified construction selects a value in the written namespace.
 * A missing member cannot be supplied by a same-named local class. */
export const resolveTsQualifiedConstructor: NonNullable<
  ScopeResolver['resolveQualifiedConstructor']
> = ({ call, rawQualifiedName, callerParsed }) => {
  if (!call) return;
  const { site, scopes } = call;
  if (!rawQualifiedName.includes('.') || constructionSources.has(site)) {
    const value = constructorValue(site, scopes);
    if (value === undefined) return;
    return value ? [[value]] : [];
  }
  const owner = qualifiedConstructorOwner(
    rawQualifiedName,
    site.inScope,
    scopes,
    site.atRange,
    callerParsed,
  );
  return owner ? [[owner]] : [];
};

/** A unique class named B cannot by itself establish the value of A.B. */
export const isQualifiedClassReceiverCandidate: ScopeResolver['isBareClassReceiverCandidate'] = ({
  candidate,
  spelling,
  inScope,
  scopes,
}) => {
  if (!spelling.includes('.')) return true;
  const owner = findClassBindingInScope(inScope, spelling, scopes, undefined, {
    purpose: 'value',
    uniqueQualifiedNameFallback: false,
  });
  return owner?.nodeId === candidate.nodeId;
};

export const checkConstructorScope = ((owner, _constructors, site, indexes) => {
  if (
    isChangedModuleValue(owner) ||
    constructorEvidence(owner, site, indexes) === 'inaccessible' ||
    (!site.rawQualifiedName &&
      owner.qualifiedName === site.name &&
      hiddenLocalClass(owner, site.inScope, indexes))
  ) {
    return { kind: 'inapplicable', candidateIds: [] };
  }
}) satisfies NonNullable<ScopeResolver['resolveConstructorCall']>;

type ScriptVisibility = (
  caller: ScopeId,
  candidate: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
) => boolean;

function hiddenReceiverBinding(
  binding: TypeRef,
  owner: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  local: boolean,
  visibleScript?: ScriptVisibility,
) {
  if (
    binding.rawName !== owner.qualifiedName ||
    (binding.source !== 'annotation' &&
      binding.source !== 'parameter-annotation' &&
      binding.source !== 'constructor-inferred')
  )
    return false;
  if (!local && indexes.scopeTree.getScope(binding.declaredAtScope)?.filePath === owner.filePath)
    return false;
  const qualified = tsQualifiedTypeLookupSpelling(binding, indexes);
  if (qualified === null) return true;
  if (!qualified && visibleScript?.(binding.declaredAtScope, owner, indexes)) return false;
  return !findClassBindingInScope(
    qualified?.scope ?? binding.declaredAtScope,
    qualified?.spelling ?? binding.rawName,
    indexes,
    undefined,
    {
      purpose: binding.source === 'constructor-inferred' ? 'value' : 'type',
      position: binding.lookupPosition,
      uniqueQualifiedNameFallback: false,
    },
  );
}

function classValueVisible(
  receiver: string,
  owner: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  visibleScript?: ScriptVisibility,
) {
  const sameName = receiver === owner.qualifiedName;
  const constructed = /^new\s+([\p{ID_Start}$_][\p{ID_Continue}$]*)\s*[(<]/u.exec(receiver)?.[1];
  if (sameName || constructed === owner.qualifiedName) {
    const visible =
      visibleScript?.(site.inScope, owner, indexes) ||
      (sameName &&
        declaredNamespaceClass(receiver, site.inScope, indexes, site.atRange)?.nodeId ===
          owner.nodeId) ||
      findClassBindingInScope(site.inScope, owner.qualifiedName, indexes, undefined, {
        purpose: 'value',
        position: site.atRange,
        uniqueQualifiedNameFallback: false,
      });
    if (visible || !sameName) return !!visible;
  }
}

/** A unique spelling cannot make an out-of-scope receiver declaration visible. */
export function receiverTypeIsOutOfScope(
  owner: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  visibleScript?: ScriptVisibility,
): boolean {
  if (!site.explicitReceiver?.name || !owner.qualifiedName) return false;
  if (owner.type !== 'Class' && owner.type !== 'Interface') return false;
  if (site.name.startsWith('#') && privateMemberOwner(site, indexes)?.nodeId !== owner.nodeId)
    return true;
  const local = hiddenLocalClass(owner, site.inScope, indexes, site);
  if (!local && indexes.scopeTree.getScope(site.inScope)?.filePath === owner.filePath) return false;
  const receiver = site.explicitReceiver.name;
  const sameName = receiver === owner.qualifiedName;
  function visibleProjectedType(binding: TypeRef | undefined) {
    if (binding?.lookupPurpose !== 'type') return false;
    const projected = projectedOwner(binding, site, indexes);
    if (projected !== undefined) return projected?.nodeId === owner.nodeId;
    // A parameter can hide an imported constructor without hiding its type.
    // The written annotation must select this owner, not an array element.
    if (binding.source !== 'parameter-annotation' && binding.source !== 'annotation') return false;
    const written = binding.declaredSpelling ?? binding.rawName;
    const { declaredAtScope: scope, lookupPosition: position } = binding;
    // A normalized union can carry the last arm's leaf. Check the selected
    // declaration at the annotation, independent of unrelated bare names.
    if (written.includes('|') && written.includes('.')) {
      const names = nonNullableArms(written);
      return (
        names.length <= INTERSECTION_LIMIT &&
        !!unionDeclarations(names, { scope, position, indexes })?.some(
          (candidate) => candidate.nodeId === owner.nodeId,
        )
      );
    }
    if (!sameName) return false;
    const declared = bindsTypeParameter(scope, written, indexes)
      ? findClassBindingInScope(scope, written, indexes, undefined, {
          purpose: 'type',
          position,
          uniqueQualifiedNameFallback: false,
        })
      : contractDeclaration(tsAppliedName(written) ?? written, { scope, position, indexes });
    return declared?.nodeId === owner.nodeId;
  }

  const changed = isChangedModuleValue(owner);
  const visible = changed
    ? undefined
    : classValueVisible(receiver, owner, site, indexes, visibleScript);
  if (visible !== undefined) return !visible;
  const binding = findReceiverTypeBinding(site.inScope, receiver, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  // An explicit type still names the declared class after a value write.
  if (changed && binding?.lookupPurpose !== 'type') return true;
  if (site.explicitReceiver.typeId === owner.nodeId && binding?.source === 'constructor-inferred')
    return false;
  if (sameName) return !visibleProjectedType(binding);
  return (
    !!binding &&
    hiddenReceiverBinding(binding, owner, indexes, local, visibleScript) &&
    !visibleProjectedType(binding)
  );
}
