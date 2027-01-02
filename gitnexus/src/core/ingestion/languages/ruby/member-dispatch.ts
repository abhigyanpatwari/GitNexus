import type { ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { walkNamedTree } from '../../utils/ast-helpers.js';
import { assertCloneable } from '../../workers/clone-safety.js';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { narrowOverloadCandidates } from '../../scope-resolution/passes/overload-narrowing.js';
import { definitionIdPosition } from '../../scope-resolution/utils/definition-id.js';

interface RubyMethodFact {
  readonly line: number;
  readonly column: number;
  readonly singleton: boolean;
  /** Set when the definition may not run, as in a branch, a loop or another method. */
  readonly conditional?: true;
}

interface RubyDispatchFacts {
  readonly kind: 'ruby';
  readonly methods: readonly RubyMethodFact[];
  readonly properties?: ReadonlyArray<RubyMethodFact & { readonly readable: boolean }>;
}

/** What can stand around a definition that always runs. */
const UNCONDITIONAL_NODES: ReadonlySet<string> = new Set([
  'program',
  'class',
  'module',
  'singleton_class',
  'body_statement',
  'begin',
  'ensure',
  'parenthesized_statements',
  'call', // `private def go`
  'argument_list',
  'assignment',
]);

const CLASS_BODIES: ReadonlySet<string> = new Set(['class', 'module', 'singleton_class']);

const factsByFile = new Map<string, RubyDispatchFacts>();
const singletonAncestors = new Map<string, Array<{ ownerId: string; singleton: boolean }>>();

/** One place where a method can be found: an owner's instance or singleton methods. */
interface RubyMethodTable {
  readonly ownerId: string;
  readonly singleton: boolean;
}

/** Direct relations of a class or module. Modules are listed in the order Ruby adds them. */
interface RubyHierarchy {
  /** The defs of a class that is opened several times. The last one has the relations. */
  readonly parts: (ownerId: string) => readonly string[];
  /** Every class and module that has one of these relations. */
  readonly owners: () => Iterable<string>;
  readonly parentClass: (ownerId: string) => string | undefined;
  readonly prepended: (ownerId: string) => readonly string[];
  readonly included: (ownerId: string) => readonly string[];
  readonly extended: (ownerId: string) => readonly string[];
}

let hierarchy: RubyHierarchy | undefined;
const instanceOrders = new Map<string, readonly string[]>();
const singletonOrders = new Map<string, readonly RubyMethodTable[]>();
/** Orders of the classes and modules that add a module, by that module. */
let hostOrders: Map<string, Array<readonly RubyMethodTable[]>> | undefined;

export function clearRubyMemberDispatch(): void {
  factsByFile.clear();
  singletonAncestors.clear();
  hierarchy = undefined;
  instanceOrders.clear();
  singletonOrders.clear();
  hostOrders = undefined;
}

export function configureRubySuperAncestors(relations: RubyHierarchy): void {
  hierarchy = relations;
  instanceOrders.clear();
  singletonOrders.clear();
  hostOrders = undefined;
}

/**
 * The modules that stand between a class and its parent, or before the class
 * when they are prepended. Each new module goes to the front with its own
 * modules behind it. One that is already here keeps its place, and the rest
 * goes behind it. One that the parent already has is skipped. This is the
 * insertion rule of `do_include_modules_at` in Ruby's class.c.
 */
function moduleSection(
  added: readonly string[],
  inherited: ReadonlySet<string>,
  relations: RubyHierarchy,
): string[] {
  const section: string[] = [];
  for (const moduleId of added) {
    let position = 0;
    for (const id of instanceOrder(moduleId, relations)) {
      const present = section.indexOf(id);
      if (present >= position) position = present + 1;
      if (present !== -1 || inherited.has(id)) continue;
      section.splice(position++, 0, id);
    }
  }
  return section;
}

/** Ruby's `ancestors`: prepended modules, the class, included modules, the parent class. */
function instanceOrder(ownerId: string, relations: RubyHierarchy): readonly string[] {
  const known = instanceOrders.get(ownerId);
  if (known !== undefined) return known;
  instanceOrders.set(ownerId, []); // A cycle adds nothing.
  const parentId = relations.parentClass(ownerId);
  const inherited = parentId === undefined ? [] : instanceOrder(parentId, relations);
  const order = [
    ...moduleSection(relations.prepended(ownerId), new Set(), relations),
    ownerId,
    ...moduleSection(relations.included(ownerId), new Set(inherited), relations),
    ...inherited,
  ];
  instanceOrders.set(ownerId, order);
  return order;
}

/** The same order for class-level methods, where `extend` adds the modules. */
function singletonOrder(classId: string, relations: RubyHierarchy): readonly RubyMethodTable[] {
  const known = singletonOrders.get(classId);
  if (known !== undefined) return known;
  singletonOrders.set(classId, []); // A cycle adds nothing.
  const parentId = relations.parentClass(classId);
  const inherited = parentId === undefined ? [] : singletonOrder(parentId, relations);
  const inheritedModules = new Set(
    inherited.filter((table) => !table.singleton).map((table) => table.ownerId),
  );
  const order = [
    { ownerId: classId, singleton: true },
    ...moduleSection(relations.extended(classId), inheritedModules, relations).map((ownerId) => ({
      ownerId,
      singleton: false,
    })),
    ...inherited,
  ];
  singletonOrders.set(classId, order);
  return order;
}

/** Where `super` looks, in order, when called from a method of `ownerId`. */
function rubySuperTables(ownerId: string, singleton: boolean): readonly RubyMethodTable[] {
  if (hierarchy === undefined) return [];
  if (singleton) return singletonOrder(ownerId, hierarchy).slice(1);
  const order = instanceOrder(ownerId, hierarchy);
  return instanceTables(order.slice(order.indexOf(ownerId) + 1));
}

const instanceTables = (ownerIds: readonly string[]): RubyMethodTable[] =>
  ownerIds.map((ownerId) => ({ ownerId, singleton: false }));

/**
 * Where `super` in a method of a module looks, for each class or module that
 * adds it. Other modules there can come between the module and its own ones.
 */
function rubyHostTables(moduleId: string): ReadonlyArray<readonly RubyMethodTable[]> {
  if (hierarchy === undefined) return [];
  if (hostOrders === undefined) {
    const hosts: typeof hostOrders = (hostOrders = new Map());
    // The end of an order is the parent's own, which the parent adds itself.
    const add = (order: readonly RubyMethodTable[], inherited: number): void => {
      for (const { ownerId, singleton } of order.slice(0, order.length - inherited)) {
        if (singleton) continue;
        const orders = hosts.get(ownerId);
        if (orders === undefined) hosts.set(ownerId, [order]);
        else orders.push(order);
      }
    };
    for (const ownerId of hierarchy.owners()) {
      const parentId = hierarchy.parentClass(ownerId);
      add(
        instanceTables(instanceOrder(ownerId, hierarchy)),
        parentId === undefined ? 0 : instanceOrder(parentId, hierarchy).length,
      );
      if (hierarchy.extended(ownerId).length > 0)
        add(
          singletonOrder(ownerId, hierarchy),
          parentId === undefined ? 0 : singletonOrder(parentId, hierarchy).length,
        );
    }
  }
  return (hostOrders.get(moduleId) ?? []).map((order) =>
    order.slice(order.findIndex((table) => !table.singleton && table.ownerId === moduleId) + 1),
  );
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
  const methods: RubyMethodFact[] = [];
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
    let conditional = false;
    let inClass = false;
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (!inClass && parent.type === 'singleton_class') singleton = true;
      inClass ||= CLASS_BODIES.has(parent.type);
      conditional ||= !UNCONDITIONAL_NODES.has(parent.type);
      if (inClass && conditional) break;
    }
    const shared = { singleton, ...(conditional ? { conditional } : {}) };
    if (accessor) {
      for (const argument of node.childForFieldName('arguments')?.namedChildren ?? []) {
        if (argument.type !== 'simple_symbol') continue;
        properties.push({
          line: argument.startPosition.row + 1,
          column: argument.startPosition.column,
          ...shared,
          readable: accessor !== 'attr_writer',
        });
      }
    } else {
      methods.push({
        line: node.startPosition.row + 1,
        column: node.startPosition.column,
        ...shared,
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

function rubyMethodFact(definition: SymbolDefinition): RubyMethodFact | undefined {
  const position = definitionIdPosition(definition.nodeId, definition.filePath);
  const facts = factsByFile.get(definition.filePath);
  if (!position || !facts) return undefined;
  const atDefinition = (entry: { line: number; column: number }) =>
    entry.line === position.line && entry.column === position.column;
  return facts.methods.find(atDefinition) ?? facts.properties?.find(atDefinition);
}

export function isRubySingleton(definition: SymbolDefinition): boolean | undefined {
  return rubyMethodFact(definition)?.singleton;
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
      const [property] = rubyReadersIn(ancestor, name, model);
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
function rubyReadersIn(
  table: RubyMethodTable,
  name: string,
  model: SemanticModel,
): SymbolDefinition[] {
  return model.fields.lookupAllByOwner(table.ownerId, name).filter((def) => {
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
 * Whether `later` stands after `earlier` in one file, so that it replaces it.
 * Ruby keeps one method per name, whatever its parameters are.
 */
function replaces(later: SymbolDefinition, earlier: SymbolDefinition): boolean {
  if (later.filePath !== earlier.filePath) return false;
  const a = rubyMethodFact(earlier);
  const b = rubyMethodFact(later);
  if (a === undefined || b === undefined || b.conditional) return false;
  return a.line < b.line || (a.line === b.line && a.column < b.column);
}

/**
 * The first method named `name` in `tables`. Ruby takes it before it checks the
 * arguments, so their number never chooses between definitions. Several are left
 * when the source does not show which one is the current one. A definition that may
 * not run leaves the next table possible too.
 */
function firstRubyMethod(
  tables: readonly RubyMethodTable[],
  name: string,
  model: SemanticModel,
): ReceiverMemberResolution {
  const possible: SymbolDefinition[] = [];
  for (const table of tables) {
    const defined = (hierarchy?.parts(table.ownerId) ?? [table.ownerId]).flatMap((ownerId) => {
      const part = { ownerId, singleton: table.singleton };
      return [...rubyMethodsIn(part, name, model), ...rubyReadersIn(part, name, model)];
    });
    possible.push(...defined.filter((method) => !defined.some((other) => replaces(other, method))));
    if (defined.some((method) => !rubyMethodFact(method)?.conditional)) break;
  }
  const [only, ...others] = possible;
  if (only === undefined) return { kind: 'unknown', candidateIds: [] };
  return others.length === 0
    ? { kind: 'resolved', definition: only }
    : { kind: 'ambiguous', candidateIds: possible.map((def) => def.nodeId) };
}

/** The method that `super` continues with. */
export const resolveRubySuperMember: NonNullable<ScopeResolver['resolveSuperMember']> = (
  owner,
  name,
  site,
  indexes,
  model,
) => {
  const singleton = selfIsRubyClass(site.callerScope ?? site.inScope, indexes);
  // Unknown when the next method is outside the project, or only an includer has it.
  const ownerId = hierarchy?.parts(owner.nodeId).at(-1) ?? owner.nodeId;
  const next = firstRubyMethod(rubySuperTables(ownerId, singleton), name, model);
  if (next.kind !== 'resolved' || singleton) return next;
  const candidateIds = new Set([next.definition.nodeId]);
  let agreed = true;
  for (const tables of rubyHostTables(ownerId)) {
    const inHost = firstRubyMethod(tables, name, model);
    if (inHost.kind === 'resolved') candidateIds.add(inHost.definition.nodeId);
    else {
      agreed = false;
      for (const id of inHost.candidateIds) candidateIds.add(id);
    }
  }
  return agreed && candidateIds.size === 1
    ? next
    : { kind: 'ambiguous', candidateIds: [...candidateIds] };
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
