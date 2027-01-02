import type { ImportEdge, ReferenceSite, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { findClassBindingInScope } from '../../scope-resolution/scope/walkers.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import {
  expandedSpreadArity,
  returnedGetterCall,
  primitiveTypes,
  selectTsPrimitiveOverload,
} from './call-arguments.js';
import { receiverTypeIsOutOfScope } from './class-values.js';
import { indexedInvocationWorkspace } from './indexed-invocations.js';
import { nonNullableArms } from './interpret.js';
import { memberShape } from './module-kind.js';
import { compareCodeUnits } from '../../../../lib/utils.js';
import { projectRootRank } from './declaration-companions.js';
import type { TsconfigScope } from './tsconfig.js';
import { referencePath } from './global-declarations.js';
import { scannedProjectSources } from './module-resolution.js';
import { scriptDependencies } from './program-imports.js';
import {
  INTERSECTION_LIMIT,
  projectionWorkspace,
  type Workspace,
} from './projection-declarations.js';
import {
  declaredEarlier,
  fixedDeclaredParameters,
  guardedOwner,
  simpleUnionArm,
  unionDeclarations,
} from './union-receiver.js';

/** Overloaded union members can agree on one concrete positional signature. Equal
 * argument applicability alone does not establish that a common signature exists. */
function samePrimitiveSignature(left: SymbolDefinition, right: SymbolDefinition): boolean {
  const a = fixedDeclaredParameters(left);
  const b = fixedDeclaredParameters(right);
  return (
    !!a &&
    !!b &&
    // A representative with a different return type could misdirect a later call.
    left.returnType === right.returnType &&
    a.length === b.length &&
    a.every((type, index) => primitiveTypes.has(type) && type === b[index])
  );
}

function unionMethodSignature(
  methods: SymbolDefinition[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
): SymbolDefinition | null | undefined {
  if (methods.length === 1) {
    const method = methods[0];
    if (!method.declarationRange || method.typeParameters?.length) return null;
    if (site.arity === 0 && method.parameterCount === 0) return method;
    return selectTsPrimitiveOverload(methods, site, indexes);
  }
  const signatures = methods.filter((method) => method.isOverloadSignature);
  if (
    signatures.length < 2 ||
    methods.length - signatures.length > 1 ||
    signatures.some((signature) => signature.typeParameters?.length)
  )
    return null;
  return selectTsPrimitiveOverload(signatures, site, indexes);
}

function unionMember(
  owner: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  staticOnly: (member: SymbolDefinition) => boolean,
) {
  for (const id of [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)]) {
    if (model.fields.lookupAllByOwner(id, site.name).some((field) => !staticOnly(field))) return;
    const methods = model.methods
      .lookupAllByOwner(id, site.name)
      .filter((method) => !staticOnly(method));
    if (!methods.length) continue;
    return { method: unionMethodSignature(methods, site, indexes), overloaded: methods.length > 1 };
  }
}

function unionArmNames(spelling: string, receiver: TypeRef, indexes: ScopeResolutionIndexes) {
  if (!spelling.includes('|')) return;
  const names = nonNullableArms(spelling);
  if (names.length < 2) return;
  if (names.every(simpleUnionArm)) return names;
  if (!spelling.includes('.') || names.length > INTERSECTION_LIMIT) return;
  return unionDeclarations(names, {
    scope: receiver.declaredAtScope,
    position: receiver.lookupPosition,
    indexes,
  });
}

// Type-only imports and dynamic imports can be owned by class, alias or
// function scopes. Build the additional lists only for a cross-file union.
function nestedSourceImports(indexes: ScopeResolutionIndexes) {
  const byFile = new Map<string, ImportEdge[]>();
  for (const id of indexes.imports.scopes()) {
    const file = indexes.scopeTree.getScope(id)?.filePath;
    if (!file || indexes.moduleScopes.get(file) === id) continue;
    const edges = indexes.imports.statementsAt(id);
    if (!edges?.length) continue;
    const list = byFile.get(file);
    if (!list) byFile.set(file, [...edges]);
    else for (const edge of edges) list.push(edge);
  }
  return byFile;
}

// Program construction visits static declarations before import expressions,
// including import types, regardless of the latter's lexical scope.
function expressionImport(edge: ImportEdge) {
  return (
    edge.kind === 'dynamic-resolved' ||
    edge.kind === 'dynamic-unresolved' ||
    (edge.kind === 'side-effect' && !!edge.typeOnly)
  );
}

function sourceImports(file: string, indexes: ScopeResolutionIndexes, workspace: Workspace) {
  const scope = indexes.moduleScopes.get(file);
  if (!scope) return;
  const outer = indexes.imports.statementsAt(scope) ?? [];
  workspace.nestedImports ??= nestedSourceImports(indexes);
  const nested = workspace.nestedImports.get(file);
  if (!nested && !outer.some(expressionImport)) return outer;
  const all = nested ? [...outer, ...nested] : [...outer];
  if (all.some((edge) => !edge.atRange)) return;
  return all.sort(
    (a, b) =>
      Number(expressionImport(a)) - Number(expressionImport(b)) ||
      (a.atRange?.startLine ?? 0) - (b.atRange?.startLine ?? 0) ||
      (a.atRange?.startCol ?? 0) - (b.atRange?.startCol ?? 0),
  );
}

function leafDependency(
  dependency: string,
  importer: string,
  indexes: ScopeResolutionIndexes,
  workspace: Workspace,
) {
  if (!sourceDependencies(dependency, indexes, workspace, () => false)) return false;
  return (
    sourceImports(importer, indexes, workspace)?.some((edge) => edge.targetFile === dependency) ||
    workspace.files
      .get(importer)
      ?.referencePaths?.some((ref) => declaredReference(importer, ref, workspace) === dependency)
  );
}

function declaredReference(file: string, ref: string, workspace: Workspace) {
  const program = workspace.program;
  return referencePath(
    file,
    ref,
    (program && scannedProjectSources(program)) ?? workspace.files,
    program,
  );
}

function sourceDependencies(
  file: string,
  indexes: ScopeResolutionIndexes,
  workspace: Workspace,
  accept: (target: string) => boolean,
) {
  const scripts = workspace.program && scriptDependencies(workspace.program, file);
  if (scripts !== undefined) return scripts?.every(accept) ?? false;
  const imports = sourceImports(file, indexes, workspace);
  if (!imports) return false;
  for (const reference of workspace.files.get(file)?.referencePaths ?? []) {
    const target = declaredReference(file, reference, workspace);
    if (target && !accept(target)) return false;
  }
  for (const edge of imports) {
    // Only literal module specifiers enter the compiler's source file list.
    if (edge.kind === 'dynamic-unresolved') continue;
    if (!edge.targetFile || !accept(edge.targetFile)) return false;
  }
  return true;
}

// Wildcard roots are grouped by their first matching include. The compiler
// enumerates direct children before descending through sorted subdirectories.
function rootOrder(a: string, b: string) {
  let offset = 0;
  for (;;) {
    const x = a.indexOf('/', offset),
      y = b.indexOf('/', offset);
    if (x < 0) return y < 0 ? compareCodeUnits(a, b) : -1;
    if (y < 0) return 1;
    const dir = compareCodeUnits(a.slice(offset, x), b.slice(offset, y));
    if (dir) return dir;
    offset = x + 1;
  }
}

function* programRoots(program: TsconfigScope) {
  if (program.files) yield* program.files;
  const files = scannedProjectSources(program);
  const count = program.include?.length ?? (program.files ? 0 : 1);
  if (!files || !count) return;
  const roots = Array.from({ length: count }, () => [] as string[]);
  for (const file of files) {
    if (!/\.(?:[jt]sx?|[cm][jt]s)$/u.test(file)) continue;
    const rank = projectRootRank(file, program, files);
    if (rank !== undefined && rank >= 0) roots[rank].push(file);
  }
  for (const group of roots) {
    group.sort(rootOrder);
    yield* group;
  }
}

// The compiler visits references and imports before a root, cutting cycles at
// their first visit. Stop at incomplete evidence and keep only the proven prefix.
function explicitSourceOrder(indexes: ScopeResolutionIndexes, workspace: Workspace) {
  const order = new Map<string, number>();
  const visiting = new Set<string>();
  function visit(file: string): boolean {
    if (order.has(file) || visiting.has(file)) return true;
    if (visiting.size >= INTERSECTION_LIMIT) return false;
    visiting.add(file);
    if (!workspace.program?.noResolve && !sourceDependencies(file, indexes, workspace, visit))
      return false;
    visiting.delete(file);
    order.set(file, order.size);
    return true;
  }
  if (workspace.program)
    for (const file of programRoots(workspace.program)) if (!visit(file)) break;
  return order;
}

function earlierSignature(
  method: SymbolDefinition,
  previous: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
) {
  const left = method.filePath,
    right = previous.filePath;
  if (left === right && method.declarationRange)
    return declaredEarlier(method.declarationRange, previous.declarationRange);
  const workspace = projectionWorkspace(indexes);
  if (!workspace?.program) return;
  const order = (workspace.sourceOrder ??= explicitSourceOrder(indexes, workspace));
  const a = order.get(left),
    b = order.get(right);
  if (a !== undefined && b !== undefined) return a < b;
  if (workspace.program.noResolve) return;
  // Even with an incomplete root list, a leaf dependency must precede its importer.
  if (leafDependency(left, right, indexes, workspace)) return true;
  if (leafDependency(right, left, indexes, workspace)) return false;
}

/** The checker takes the first compatible signature from its ordered union of
 * member types. For equally named methods in one file, declaration position
 * determines that order, including methods inherited from a base class. */
export function representativeUnionOwner(
  receiver: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  staticOnly: (member: SymbolDefinition) => boolean,
): SymbolDefinition | null | undefined {
  const spelling = receiver.declaredSpelling ?? receiver.rawName;
  if (site.kind !== 'call') return undefined;
  const narrowed = guardedOwner(site, indexes, receiver, spelling, staticOnly);
  if (narrowed === null) return null;
  if (narrowed && 'nodeId' in narrowed) return narrowed;
  const shared = narrowed && 'agreed' in narrowed ? narrowed : undefined;
  // A predicate can retain several structural peers. Use the same signature
  // order as an unguarded union without looking up their names at the use.
  const names = Array.isArray(narrowed)
    ? narrowed
    : (shared?.candidates ?? unionArmNames(spelling, receiver, indexes));
  if (names === null) return null;
  if (!names) return;
  const owner = orderedUnionOwner(names, receiver, site, indexes, model, staticOnly);
  if (shared && owner && !shared.agreed.has(owner.nodeId)) return null;
  return owner;
}

function orderedUnionOwner(
  names: readonly (string | SymbolDefinition)[],
  receiver: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  staticOnly: (member: SymbolDefinition) => boolean,
) {
  let first: { owner: SymbolDefinition; method: SymbolDefinition } | undefined;
  const selected: SymbolDefinition[] = [];
  let hasOverloads = false;
  const lookup = (name: string) =>
    findClassBindingInScope(receiver.declaredAtScope, name, indexes, undefined, {
      position: receiver.lookupPosition,
      purpose: 'type',
      uniqueQualifiedNameFallback: false,
    });
  function acceptMember(owner: SymbolDefinition) {
    const member = unionMember(owner, site, indexes, model, staticOnly);
    if (!member?.method?.declarationRange) return false;
    const { method } = member;
    hasOverloads ||= member.overloaded;
    selected.push(method);
    const earlier = !first || earlierSignature(method, first.method, indexes);
    if (earlier === undefined) return false;
    if (earlier) first = { owner, method };
    return true;
  }
  for (const name of names) {
    const owner = typeof name === 'string' ? lookup(name) : name;
    if (!owner) return undefined;
    if (!acceptMember(owner)) return null;
  }
  if (!first) return null;
  const representative = first.method;
  if (
    hasOverloads &&
    selected.some(
      (method) => method !== representative && !samePrimitiveSignature(representative, method),
    )
  )
    return null;
  return first.owner;
}

/** A valid index can select a property whose written type cannot be called with these arguments. */
export const resolveIndexedInvocation: NonNullable<ScopeResolver['resolveReceiverMember']> = (
  owner,
  name,
  site,
  indexes,
  model,
  excludeMember,
) => {
  if (!site.receiverChain || owner.type !== 'Class') return;
  const workspace = indexedInvocationWorkspace(indexes.scopeTree);
  if (workspace?.merged.has(owner.nodeId) !== false) return;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  const facts = file === undefined ? undefined : workspace.facts.get(file);
  const key = sourceRangeKey(site.atRange);
  const fixed = facts?.calls[key];
  if (fixed === undefined) return;
  const candidates = [
    ...model.methods.lookupAllByOwner(owner.nodeId, name),
    ...model.fields.lookupAllByOwner(owner.nodeId, name),
  ];
  if (candidates.length !== 1) return;
  const member = candidates[0];
  const shape = memberShape(member, workspace.facts.get(member.filePath));
  if (shape === undefined || excludeMember?.(member)) return;
  const spread = expandedSpreadArity(site, indexes, facts?.arguments?.[key]);
  const count = spread ?? fixed;
  const max = typeof shape === 'object' ? shape.max : shape;
  if (typeof max === 'string' || count > max)
    return { kind: 'inapplicable', candidateIds: [member.nodeId] };
  if (spread === undefined && (site.arity !== fixed || typeof shape !== 'object')) return;
  const min = typeof shape === 'object' ? shape.min : member.requiredParameterCount;
  if (min === undefined || receiverTypeIsOutOfScope(owner, site, indexes)) return;
  if (count < min) return { kind: 'inapplicable', candidateIds: [member.nodeId] };
  if (typeof shape === 'object') return returnedGetterCall(member, site, indexes, count, shape);
  return { kind: 'resolved', definition: member };
};
