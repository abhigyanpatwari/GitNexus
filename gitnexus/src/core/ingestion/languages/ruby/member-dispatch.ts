import type { ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { walkNamedTree } from '../../utils/ast-helpers.js';
import { assertCloneable } from '../../workers/clone-safety.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { narrowOverloadCandidates } from '../../scope-resolution/passes/overload-narrowing.js';
import { definitionIdPosition } from '../../scope-resolution/utils/definition-id.js';

interface RubyDispatchFacts {
  readonly kind: 'ruby';
  readonly methods: ReadonlyArray<{
    readonly line: number;
    readonly column: number;
    readonly singleton: boolean;
  }>;
  readonly properties?: ReadonlyArray<{
    readonly line: number;
    readonly column: number;
    readonly singleton: boolean;
    readonly readable: boolean;
  }>;
}

const factsByFile = new Map<string, RubyDispatchFacts>();
const singletonAncestors = new Map<string, Array<{ ownerId: string; singleton: boolean }>>();

/** One place where a method can be found: an owner's instance or singleton methods. */
interface RubyMethodTable {
  readonly ownerId: string;
  readonly singleton: boolean;
}

/** Direct relations of a class or module. Lists are in source order. */
interface RubyHierarchy {
  readonly parentClass: (ownerId: string) => string | undefined;
  readonly prepended: (ownerId: string) => readonly string[];
  readonly included: (ownerId: string) => readonly string[];
  readonly extended: (ownerId: string) => readonly string[];
}

let hierarchy: RubyHierarchy | undefined;
const instanceOrders = new Map<string, readonly string[]>();

export function clearRubyMemberDispatch(): void {
  factsByFile.clear();
  singletonAncestors.clear();
  hierarchy = undefined;
  instanceOrders.clear();
}

export function configureRubySuperAncestors(relations: RubyHierarchy): void {
  hierarchy = relations;
  instanceOrders.clear();
}

/**
 * Ruby's `ancestors`: prepended modules, the class itself, included modules,
 * then the parent class. The last module named comes first, and a module that
 * the parent class already has is not added again.
 */
function instanceOrder(ownerId: string, relations: RubyHierarchy): readonly string[] {
  const known = instanceOrders.get(ownerId);
  if (known !== undefined) return known;
  instanceOrders.set(ownerId, []); // A cycle adds nothing.
  const parentId = relations.parentClass(ownerId);
  const inherited = parentId === undefined ? [] : instanceOrder(parentId, relations);
  const inheritedIds = new Set(inherited);
  const modules = (ids: readonly string[]): string[] =>
    [...ids].reverse().flatMap((id) => instanceOrder(id, relations));
  const order = [
    ...new Set([
      ...modules(relations.prepended(ownerId)),
      ownerId,
      ...modules(relations.included(ownerId)).filter((id) => !inheritedIds.has(id)),
      ...inherited,
    ]),
  ];
  instanceOrders.set(ownerId, order);
  return order;
}

/** Where `super` looks, in order, when called from a method of `ownerId`. */
function rubySuperTables(ownerId: string, singleton: boolean): RubyMethodTable[] {
  if (hierarchy === undefined) return [];
  const relations = hierarchy;
  if (!singleton) {
    const order = instanceOrder(ownerId, relations);
    return order.slice(order.indexOf(ownerId) + 1).map((id) => ({ ownerId: id, singleton: false }));
  }
  const tables: RubyMethodTable[] = [];
  const visited = new Set<string>();
  for (
    let classId: string | undefined = ownerId;
    classId !== undefined && !visited.has(classId);
    classId = relations.parentClass(classId)
  ) {
    visited.add(classId);
    if (classId !== ownerId) tables.push({ ownerId: classId, singleton: true });
    for (const moduleId of [...relations.extended(classId)].reverse())
      for (const id of instanceOrder(moduleId, relations))
        tables.push({ ownerId: id, singleton: false });
  }
  return tables;
}

/** Singleton inheritance uses class ancestors and the instance methods of extended modules. */
export function configureRubySingletonAncestors(
  classAncestors: ReadonlyMap<string, readonly string[]>,
  extendedModules: ReadonlyMap<string, readonly string[]>,
  instanceAncestors: ReadonlyMap<string, readonly string[]>,
): void {
  singletonAncestors.clear();
  for (const ownerId of new Set([...classAncestors.keys(), ...extendedModules.keys()])) {
    const ancestors: Array<{ ownerId: string; singleton: boolean }> = [];
    for (const classId of [ownerId, ...(classAncestors.get(ownerId) ?? [])]) {
      ancestors.push({ ownerId: classId, singleton: true });
      for (const moduleId of [...(extendedModules.get(classId) ?? [])].reverse())
        for (const id of [moduleId, ...(instanceAncestors.get(moduleId) ?? [])])
          ancestors.push({ ownerId: id, singleton: false });
    }
    singletonAncestors.set(ownerId, ancestors);
  }
}

/** Only plain declaration facts cross the worker boundary. */
export function recordRubyMemberDispatch(root: SyntaxNode, filePath: string): void {
  const methods: Array<{ line: number; column: number; singleton: boolean }> = [];
  const properties: NonNullable<RubyDispatchFacts['properties']>[number][] = [];
  walkNamedTree(root, (node) => {
    const accessor = node.type === 'call' ? node.childForFieldName('method')?.text : undefined;
    if (
      node.type !== 'method' &&
      node.type !== 'singleton_method' &&
      !['attr_reader', 'attr_writer', 'attr_accessor'].includes(accessor ?? '')
    )
      return;
    let singleton = node.type === 'singleton_method';
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (
        parent.type === 'class' ||
        parent.type === 'module' ||
        parent.type === 'method' ||
        parent.type === 'singleton_method'
      )
        break;
      if (parent.type === 'singleton_class') {
        singleton = true;
        break;
      }
    }
    if (accessor) {
      for (const argument of node.childForFieldName('arguments')?.namedChildren ?? []) {
        if (argument.type !== 'simple_symbol') continue;
        properties.push({
          line: argument.startPosition.row + 1,
          column: argument.startPosition.column,
          singleton,
          readable: accessor !== 'attr_writer',
        });
      }
    } else {
      methods.push({
        line: node.startPosition.row + 1,
        column: node.startPosition.column,
        singleton,
      });
    }
  });
  factsByFile.set(filePath, { kind: 'ruby', methods, properties });
}

export function collectRubyMemberDispatch(filePath: string): RubyDispatchFacts | undefined {
  return assertCloneable(factsByFile.get(filePath));
}

export function applyRubyMemberDispatch(parsed: ParsedFile): void {
  const facts = parsed.captureSideChannel as RubyDispatchFacts | undefined;
  if (facts?.kind === 'ruby') factsByFile.set(parsed.filePath, facts);
}

export function isRubySingleton(definition: SymbolDefinition): boolean | undefined {
  const position = definitionIdPosition(definition.nodeId, definition.filePath);
  const facts = factsByFile.get(definition.filePath);
  if (!position || !facts) return undefined;
  const atDefinition = (entry: { line: number; column: number }) =>
    entry.line === position.line && entry.column === position.column;
  return (facts.methods.find(atDefinition) ?? facts.properties?.find(atDefinition))?.singleton;
}

export const resolveRubyReceiverMember: NonNullable<ScopeResolver['resolveReceiverMember']> = (
  owner,
  name,
  site,
  indexes,
  model,
) => {
  if (site.kind !== 'call' || !site.explicitReceiver) return undefined;
  const receiver = site.explicitReceiver.name;
  let singleton = false;
  if (receiver === 'self') {
    singleton = selfIsRubyClass(site.inScope, indexes);
  } else {
    singleton = lookupNameClaim(site.inScope, receiver, indexes, {
      position: site.atRange,
      purpose: 'value',
    }).bindings.some((binding) => binding.def.nodeId === owner.nodeId);
  }
  const ancestors = singleton
    ? (singletonAncestors.get(owner.nodeId) ?? [{ ownerId: owner.nodeId, singleton: true }])
    : [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)].map((ownerId) => ({
        ownerId,
        singleton: false,
      }));
  for (const ancestor of ancestors) {
    const candidates = rubyMethodsIn(ancestor, name, model);
    if (!candidates.length) {
      const property = rubyReaderIn(ancestor, name, model);
      if (property)
        return site.arity === undefined || site.arity === 0
          ? { kind: 'resolved', definition: property }
          : { kind: 'ambiguous', candidateIds: [] };
      continue;
    }
    const compatible = narrowOverloadCandidates(candidates, site.arity, site.argumentTypes);
    return compatible.length === 1
      ? { kind: 'resolved', definition: compatible[0]! }
      : { kind: 'ambiguous', candidateIds: compatible.map((def) => def.nodeId) };
  }
  // A top-level `def` is a method of Object, so `self` reaches it once no
  // ancestor answers. The captures give a receiver-less call a `self`
  // receiver beside a same-named local or parameter; that call must keep
  // the top-level target a plain free call resolves to.
  const topLevel = receiver === 'self' ? rubyTopLevelMethods(site, name, indexes) : [];
  const compatible = narrowOverloadCandidates(topLevel, site.arity, site.argumentTypes);
  const [only] = compatible;
  return only !== undefined && compatible.length === 1
    ? { kind: 'resolved', definition: only }
    : { kind: 'ambiguous', candidateIds: compatible.map((def) => def.nodeId) };
};

/** Whether `self` is the class itself: in a singleton method or a class body. */
function selfIsRubyClass(inScope: ScopeId, indexes: ScopeResolutionIndexes): boolean {
  for (
    let scope = indexes.scopeTree.getScope(inScope);
    scope;
    scope = scope.parent ? indexes.scopeTree.getScope(scope.parent) : undefined
  ) {
    const method = scope.ownedDefs.find((def) => def.type === 'Method' || def.type === 'Function');
    if (method) return isRubySingleton(method) === true;
    if (scope.kind === 'Class') return true;
  }
  return false;
}

function rubyMethodsIn(
  table: RubyMethodTable,
  name: string,
  model: SemanticModel,
): SymbolDefinition[] {
  return model.methods
    .lookupAllByOwner(table.ownerId, name)
    .filter((def) => isRubySingleton(def) === table.singleton);
}

/**
 * Attribute macros create methods, but ingestion stores their declarations in
 * the field registry. Check each owner before advancing to its parent.
 */
function rubyReaderIn(
  table: RubyMethodTable,
  name: string,
  model: SemanticModel,
): SymbolDefinition | undefined {
  return model.fields.lookupAllByOwner(table.ownerId, name).find((def) => {
    const position = definitionIdPosition(def.nodeId, def.filePath);
    const facts =
      position &&
      factsByFile
        .get(def.filePath)
        ?.properties?.find(
          (entry) => entry.line === position.line && entry.column === position.column,
        );
    return facts?.singleton === table.singleton && facts.readable;
  });
}

/**
 * The method that `super` continues with. Ruby takes the first one it finds
 * and then checks the arguments, so the argument count only chooses between
 * several definitions in one class.
 */
export const resolveRubySuperMember: NonNullable<ScopeResolver['resolveSuperMember']> = (
  enclosingClass,
  name,
  site,
  indexes,
  model,
) => {
  const singleton = selfIsRubyClass(site.inScope, indexes);
  for (const table of rubySuperTables(enclosingClass.nodeId, singleton)) {
    const methods = rubyMethodsIn(table, name, model);
    if (methods.length === 0) {
      const reader = rubyReaderIn(table, name, model);
      if (reader !== undefined) return { kind: 'resolved', definition: reader };
      continue;
    }
    const fitting =
      methods.length === 1 ? methods : narrowOverloadCandidates(methods, site.arity, undefined);
    return fitting.length === 1
      ? { kind: 'resolved', definition: fitting[0]! }
      : { kind: 'ambiguous', candidateIds: fitting.map((def) => def.nodeId) };
  }
  // The next method is outside the project, or a module's includer decides it.
  return { kind: 'unknown', candidateIds: [] };
};

/** The ownerless methods named `name` that the call's file declares or requires. */
function rubyTopLevelMethods(
  site: Parameters<NonNullable<ScopeResolver['resolveReceiverMember']>>[2],
  name: string,
  indexes: Parameters<NonNullable<ScopeResolver['resolveReceiverMember']>>[3],
): SymbolDefinition[] {
  let scope = indexes.scopeTree.getScope(site.inScope);
  while (scope !== undefined && scope.kind !== 'Module')
    scope = scope.parent === null ? undefined : indexes.scopeTree.getScope(scope.parent);
  if (scope === undefined) return [];
  // Looked up from the file scope as a callee: the enclosing method's and
  // class's own names, and any local of the file, are not in this namespace.
  const methods = new Map<string, SymbolDefinition>();
  for (const { def } of lookupNameClaim(scope.id, name, indexes, {
    purpose: 'value',
    callee: true,
  }).bindings) {
    if ((def.type === 'Function' || def.type === 'Method') && def.ownerId === undefined)
      methods.set(def.nodeId, def);
  }
  return [...methods.values()];
}
