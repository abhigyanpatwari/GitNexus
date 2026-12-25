import type { ParsedFile, ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../../graph/types.js';
import {
  AMBIGUOUS_POSITION,
  qualifiedKey,
  receiverShapeTag,
  type GraphNodeLookup,
} from '../../scope-resolution/graph-bridge/node-lookup.js';
import { resolveDefGraphId } from '../../scope-resolution/graph-bridge/ids.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import {
  isOverloadAmbiguousAfterNormalization,
  narrowOverloadCandidates,
  narrowOverloads,
} from '../../scope-resolution/passes/overload-narrowing.js';
import { isClassLike } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { parameterShapeIdTag } from '../../utils/method-props.js';
import { cppInlineNamespaceNames } from './adl.js';
import { cppConstraintCompatibility } from './constraint-filter.js';
import { preferCppConstraint } from './constraint-order.js';
import {
  clearCppImplicitObjects,
  cppCallObject,
  cppImplicitObjectFacts,
  cppMethodObject,
  cppObjectCanBind,
  cppObjectNoWorse,
  cppReceiverQualifier,
  type CppImplicitObject,
} from './implicit-object.js';
import { CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES, cppConversionRank } from './conversion-rank.js';

interface CapturedBaseEdge {
  readonly childName: string;
  readonly childQualifiedName?: string;
  readonly baseName: string;
  readonly baseQualifiedName?: string;
  readonly isVirtual: boolean;
  readonly isPublic?: boolean;
  readonly isProtected?: true;
}

interface CapturedMemberUsing {
  readonly childName: string;
  readonly childQualifiedName?: string;
  readonly baseName: string;
  readonly baseQualifiedName?: string;
  readonly memberName: string;
}

export interface CppMemberLookupSideChannel {
  readonly baseEdges: readonly CapturedBaseEdge[];
  readonly memberUsings: readonly CapturedMemberUsing[];
  /** Names absent from the ordinary scope declarations. The start of the
   * syntax node identifies its class, namespace or alias declaration. */
  readonly typeNames?: readonly CapturedTypeName[];
}

interface CapturedTypeName {
  readonly startLine: number;
  readonly startCol: number;
  readonly name: string;
  readonly templateArity?: number;
  /** Only present when trailing defaults permit a shorter argument list. */
  readonly requiredTemplateArity?: number;
}

const capturedByFile = new Map<string, CppMemberLookupSideChannel>();
const typeNamesByPosition = new WeakMap<
  CppMemberLookupSideChannel,
  Map<string, CapturedTypeName>
>();

/** Share sparse type-name facts between using and alias lookup. A new
 * parse or worker replay replaces the file snapshot and its cache key. */
export function cppTypeNameAt(file: string, at: Pick<CapturedTypeName, 'startLine' | 'startCol'>) {
  const facts = capturedByFile.get(file);
  if (!facts?.typeNames) return;
  let entries = typeNamesByPosition.get(facts);
  if (!entries) {
    entries = new Map(facts.typeNames.map((name) => [name.startLine + ':' + name.startCol, name]));
    typeNamesByPosition.set(facts, entries);
  }
  return entries.get(at.startLine + ':' + at.startCol);
}

let directParentsByDefId = new Map<string, readonly string[]>();
let virtualEdges = new Set<string>();
let ancestorsByDefId = new Map<string, ReadonlySet<string>>();
let memberUsingsByDefId = new Map<
  string,
  readonly { readonly baseDefId: string; readonly memberName: string }[]
>();
let inheritedLookupCache = new Map<string, CachedInheritedLookup>();
const possibleBaseNames = new Map<string, Set<string>>();
const conversionClassIds = new Map<string, string>();
interface ConversionParent {
  readonly id?: string;
  readonly isVirtual: boolean;
  readonly isPublic: boolean;
  readonly isProtected?: true;
}
const conversionParents = new Map<string, ConversionParent[]>();
type BaseAccess = 'accessible' | 'inaccessible' | 'ambiguous';
const accessibleBaseCache = new Map<string, BaseAccess>();

const inheritedConstructorOwners = new Set<string>();

export function cppConversionBaseNames(
  type: string,
  constructors = false,
): ReadonlySet<string> | undefined {
  if (constructors && !inheritedConstructorOwners.has(type)) return undefined;
  return possibleBaseNames.get(type);
}

/** An unqualified class spelling is usable here only when the workspace index
 * maps it and the qualified spelling to the same unambiguous declaration. */
export function sameCppConversionClass(left: string, right: string): boolean {
  if (left === right || !(left.includes('::') || right.includes('::'))) return false;
  const id = conversionClassIds.get(left);
  return !!id && id === conversionClassIds.get(right);
}

export function cppMayDeriveFrom(derived: string, base: string): boolean {
  const child = conversionClassIds.get(derived);
  const parent = conversionClassIds.get(base);
  if (child && parent) return isAncestor(parent, child);
  const names = cppConversionBaseNames(derived);
  if (!names) return false;
  return (
    names.has(base) ||
    (!base.includes('::') && [...names].some((name) => name.endsWith('::' + base)))
  );
}

function canTraverseBase(child: string, base: ConversionParent, caller?: string): boolean {
  if (base.isPublic || caller === child) return true;
  return base.isProtected === true && caller !== undefined && isAncestor(child, caller);
}

// Every path to a virtual base shares the same subobject. A non-virtual
// edge identifies a separate subobject within its immediate derived object.
function baseSubobject(path: string, base: string, isVirtual: boolean): string {
  return isVirtual ? base : `${path}\0${base}`;
}

/** A private path can introduce a second non-virtual copy of the base,
 * even if only one of the paths is accessible to the caller. */
function inspectBasePaths(derived: string, target: string, caller?: string): BaseAccess {
  const pending = [{ id: derived, subobject: derived, accessible: true }];
  const subobjects = new Set<string>();
  let accessible = false;
  let visits = 0;
  for (let current = pending.pop(); current; current = pending.pop()) {
    if (++visits > MAX_INHERITANCE_VISITS) return 'ambiguous';
    if (current.id === target) {
      subobjects.add(current.subobject);
      accessible ||= current.accessible;
      continue;
    }
    for (const parent of conversionParents.get(current.id) ?? []) {
      // An unresolved sibling could introduce another target subobject.
      if (!parent.id) return 'ambiguous';
      pending.push({
        id: parent.id,
        subobject: baseSubobject(current.subobject, parent.id, parent.isVirtual),
        accessible: current.accessible && canTraverseBase(current.id, parent, caller),
      });
    }
  }
  if (subobjects.size !== 1) return 'ambiguous';
  return accessible ? 'accessible' : 'inaccessible';
}

function baseAccess(source: string, target: string, caller?: string): BaseAccess {
  if (source === target) return 'accessible';
  const key = `${source}\0${target}\0${caller ?? ''}`;
  let access = accessibleBaseCache.get(key);
  if (access === undefined) {
    access = inspectBasePaths(source, target, caller);
    accessibleBaseCache.set(key, access);
  }
  return access;
}

export function cppHasPublicBase(source: string, target: string): boolean {
  return baseAccess(source, target) === 'accessible';
}

/** A static method can have access metadata without an implicit object.
 * Only instance calls require a unique, accessible base subobject. */
export function cppCanAccessQualifiedMember(
  receiver: string,
  qualifier: string,
  selected: SymbolDefinition,
  caller: string | undefined,
): boolean {
  const method = cppMethodObject(selected);
  if (!method) return true;
  const declaring = selected.ownerId ?? qualifier;
  if (method.restrictedAccess && caller !== declaring) {
    if (!method.isProtected || !caller || !isAncestor(declaring, caller)) return false;
    if (!method.isStatic && caller !== receiver && !isAncestor(caller, receiver)) return false;
  }
  return method.isStatic || baseAccess(receiver, qualifier, caller) === 'accessible';
}

export function cppBaseConversionRank(derived: string, base: string): number {
  const source = conversionClassIds.get(derived);
  const target = conversionClassIds.get(base);
  if (!source || !target) return Number.NaN;
  return cppHasPublicBase(source, target) ? 2 : Number.NaN;
}

const unaddressableMemberDefs = new Set<string>();

const MAX_INHERITANCE_VISITS = 4096;

type CachedInheritedLookup =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'candidates';
      readonly foundIn: string;
      readonly definitions: readonly SymbolDefinition[];
    }
  | { readonly kind: 'ambiguous'; readonly candidateIds: readonly string[] };

export function clearCppMemberLookupState(): void {
  clearCppImplicitObjects();
  capturedByFile.clear();
  directParentsByDefId = new Map();
  virtualEdges = new Set();
  ancestorsByDefId = new Map();
  inheritedConstructorOwners.clear();
  possibleBaseNames.clear();
  conversionClassIds.clear();
  conversionParents.clear();
  accessibleBaseCache.clear();
  memberUsingsByDefId = new Map();
  inheritedLookupCache = new Map();
  unaddressableMemberDefs.clear();
}

function permitsFixedTarget(param: SyntaxNode, head: string): boolean {
  switch (param.type) {
    case 'type_parameter_declaration':
      return directChildOfType(param, 'type_identifier')?.text !== head;
    case 'optional_type_parameter_declaration':
      return param.childForFieldName('name')?.text !== head;
    case 'parameter_declaration':
    case 'optional_parameter_declaration':
      return param.childForFieldName('declarator')?.text !== head;
    default:
      // Packs and template-template parameters need different matching rules.
      return false;
  }
}

/** A fixed target needs no substitution. Count both type and value parameters,
 * but never treat a template parameter as a namespace or class of the same name. */
function fixedAliasArity(alias: SyntaxNode, template: SyntaxNode) {
  const target = alias.childForFieldName('type')?.childForFieldName('type');
  if (
    !target ||
    !['type_identifier', 'qualified_identifier', 'template_type'].includes(target.type)
  )
    return;
  if (directChildOfType(template, 'requires_clause')) return;
  const head = target.text.split(/::|</, 1)[0].trimEnd();
  let total = 0;
  let required = 0;
  for (const param of template.childForFieldName('parameters')?.namedChildren ?? []) {
    if (param.type === 'comment') continue;
    if (!permitsFixedTarget(param, head)) return;
    total++;
    if (!param.type.startsWith('optional_')) required++;
  }
  if (!total) return;
  return {
    templateArity: total,
    requiredTemplateArity: required < total ? required : undefined,
  };
}

function isForwardDeclaration(node: SyntaxNode): boolean {
  // An include guard can wrap the entire declaration list. Preserve its
  // lexical owner, including blocks inside nested conditional branches.
  let parent = node.parent;
  while (parent?.type.startsWith('preproc_')) parent = parent.parent;
  switch (parent?.type) {
    case 'translation_unit':
    case 'declaration_list':
    case 'compound_statement':
      return true;
    case 'field_declaration':
      // `struct Item;` declares a nested class. `struct Item* p;` can
      // refer to an existing outer type instead.
      return !parent.childForFieldName('declarator');
    default:
      return false;
  }
}

export function captureCppMemberLookupFacts(root: SyntaxNode, filePath: string): void {
  const baseEdges: CapturedBaseEdge[] = [];
  const memberUsings: CapturedMemberUsing[] = [];
  const typeNames: CapturedTypeName[] = [];
  const record = (
    node: SyntaxNode,
    name: string,
    facts?: Pick<CapturedTypeName, 'templateArity' | 'requiredTemplateArity'>,
  ) => {
    const { row, column } = node.startPosition;
    typeNames.push({ startLine: row + 1, startCol: column, name, ...facts });
  };
  const stack: SyntaxNode[] = [root];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (
      node.type === 'class_specifier' ||
      node.type === 'struct_specifier' ||
      node.type === 'union_specifier'
    ) {
      const childName = classNameOf(node);
      const childQualifiedName = classQualifiedNameOf(node);
      if (childName !== '') {
        const baseClause = directChildOfType(node, 'base_class_clause');
        if (baseClause !== null) {
          captureBaseEdges(baseClause, childName, childQualifiedName, baseEdges);
        }
        const body = directChildOfType(node, 'field_declaration_list');
        if (body === null && isForwardDeclaration(node)) record(node, childName);
        if (body !== null) {
          for (let i = 0; i < body.namedChildCount; i++) {
            const child = body.namedChild(i);
            if (child?.type !== 'using_declaration') continue;
            const parsed = parseMemberUsing(child, childName, childQualifiedName);
            if (parsed !== undefined) memberUsings.push(parsed);
          }
        }
      }
    } else if (node.type === 'namespace_definition') {
      const name = node.childForFieldName('name');
      if (name?.type === 'nested_namespace_specifier') {
        record(
          node,
          name
            .descendantsOfType('namespace_identifier')
            .map((part) => part.text)
            .join('.'),
        );
      }
    } else if (node.type === 'alias_declaration' && node.parent?.type === 'template_declaration') {
      const name = node.childForFieldName('name');
      const arity = fixedAliasArity(node, node.parent);
      if (name && arity) record(node, name.text, arity);
    }
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child !== null) stack.push(child);
    }
  }

  if (baseEdges.length === 0 && memberUsings.length === 0 && typeNames.length === 0) {
    capturedByFile.delete(filePath);
  } else {
    capturedByFile.set(filePath, {
      baseEdges,
      memberUsings,
      ...(typeNames.length && { typeNames }),
    });
  }
}

export function collectCppMemberLookupSideChannel(filePath: string): CppMemberLookupSideChannel {
  return capturedByFile.get(filePath) ?? { baseEdges: [], memberUsings: [] };
}

function hasBaseNames(entry: Partial<CapturedBaseEdge> | undefined): boolean {
  return (
    typeof entry?.childName === 'string' &&
    typeof entry.baseName === 'string' &&
    (entry.childQualifiedName === undefined || typeof entry.childQualifiedName === 'string') &&
    (entry.baseQualifiedName === undefined || typeof entry.baseQualifiedName === 'string')
  );
}

function validAliasArity({
  templateArity: total,
  requiredTemplateArity: required,
}: CapturedTypeName): boolean {
  if (total === undefined) return required === undefined;
  if (!Number.isSafeInteger(total) || total <= 0) return false;
  return (
    required === undefined || (Number.isSafeInteger(required) && required >= 0 && required < total)
  );
}

export function applyCppMemberLookupSideChannel(
  filePath: string,
  data: CppMemberLookupSideChannel | undefined,
): void {
  const edges = data?.baseEdges;
  const usings = data?.memberUsings;
  const validEdges =
    Array.isArray(edges) &&
    edges.every(
      (edge) =>
        hasBaseNames(edge) &&
        typeof edge.isVirtual === 'boolean' &&
        (edge.isPublic === undefined || typeof edge.isPublic === 'boolean') &&
        (edge.isProtected === undefined || (edge.isProtected === true && !edge.isPublic)),
    );
  const validUsings =
    Array.isArray(usings) &&
    usings.every((item) => hasBaseNames(item) && typeof item.memberName === 'string');
  const names = data?.typeNames ?? [];
  const validNames =
    Array.isArray(names) &&
    names.every(
      (name) =>
        typeof name?.name === 'string' &&
        Number.isSafeInteger(name.startLine) &&
        name.startLine > 0 &&
        Number.isSafeInteger(name.startCol) &&
        name.startCol >= 0 &&
        validAliasArity(name),
    );
  if (
    !validEdges ||
    !validUsings ||
    !validNames ||
    (edges.length === 0 && usings.length === 0 && names.length === 0)
  ) {
    capturedByFile.delete(filePath);
    return;
  }
  capturedByFile.set(filePath, {
    baseEdges: edges.slice(),
    memberUsings: usings.slice(),
    ...(names.length && { typeNames: names.slice() }),
  });
}

/** Join detached bodies to their declaration when explicit parameter shapes coincide. */
function anchorQualifiedMember(
  def: SymbolDefinition,
  graph: KnowledgeGraph,
  lookup: GraphNodeLookup,
): void {
  if (def.type !== 'Method' || !def.qualifiedName?.includes('.')) return;
  const shape = parameterShapeIdTag(def.parameterTypes, def.parameterTypeClasses, true);
  const receiver = cppMethodObject(def);
  const qualifier = cppReceiverQualifier(receiver);
  if (!shape && !qualifier) return;
  const name = definitionQualifiedName(def);
  const key = (tag: string) => qualifiedKey(def.filePath, 'Method', name + tag);
  if (shape && lookup.get(key(shape)) !== AMBIGUOUS_POSITION) return;
  // An unqualified detached definition has no implicit-object record. Use that
  // convention only when the file's provider facts were actually collected.
  if (!cppImplicitObjectFacts(def.filePath)) return;
  const id = lookup.get(
    key(
      receiverShapeTag(
        shape,
        receiver?.cv.includes('const') === true,
        qualifier,
        def.parameterTypes,
      ),
    ),
  );
  const declaration = id ? graph.getNode(id)?.properties : undefined;
  if (declaration?.startLine !== undefined && typeof declaration.startColumn === 'number') {
    def.graphPosition = { startLine: declaration.startLine + 1, startCol: declaration.startColumn };
  }
}

export function buildCppMemberLookupMro(
  graph: KnowledgeGraph,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
): Map<string, string[]> {
  for (const parsed of parsedFiles) {
    for (const def of parsed.localDefs) anchorQualifiedMember(def, graph, nodeLookup);
  }
  populateResolvedHierarchy(graph, parsedFiles, nodeLookup);
  return buildMro(graph, parsedFiles, nodeLookup, defaultLinearize);
}

export function resolveCppReceiverMember(
  ownerDef: SymbolDefinition,
  memberName: string,
  callsite: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  if (callsite.kind !== 'call') return undefined;
  const receiver = cppCallObject(
    scopes.scopeTree.getScope(callsite.inScope)?.filePath,
    callsite,
    scopes,
  );

  if (!memberUsingsByDefId.has(ownerDef.nodeId)) {
    const own = model.methods.lookupAllByOwner(ownerDef.nodeId, memberName);
    if (own.length) return chooseOverload(uniqueDefinitions(own), callsite, receiver);
  }

  const lookup = inheritedLookupSet(ownerDef.nodeId, memberName, model);
  if (lookup.kind === 'none') return undefined;
  if (lookup.kind === 'ambiguous') return lookup;
  const result = chooseOverload(lookup.definitions, callsite, receiver);
  if (result?.kind !== 'resolved') return result;
  // A using-declaration can make a member public, but cannot choose
  // between two subobjects. Check the selected overload, not the entire set.
  const method = result.definition;
  if (method.ownerId && method.ownerId !== lookup.foundIn) {
    const object = cppMethodObject(method);
    if (object && !object.isStatic && baseAccess(ownerDef.nodeId, method.ownerId) === 'ambiguous')
      return { kind: 'ambiguous', candidateIds: [method.nodeId] };
  }
  return result;
}

interface MemberOccurrence {
  readonly ownerDefId: string;
  readonly definitions: readonly SymbolDefinition[];
  readonly path: readonly string[];
  readonly virtualAnchor?: string;
}

function collectInheritedOccurrences(
  ownerDefId: string,
  declarations: (id: string) => readonly SymbolDefinition[],
  path: readonly string[],
  virtualAnchor: string | undefined,
  active: Set<string>,
  budget: { remaining: number; truncated: boolean },
): MemberOccurrence[] {
  if (budget.remaining <= 0) {
    budget.truncated = true;
    return [];
  }
  budget.remaining--;
  if (active.has(ownerDefId)) return [];
  const nextActive = new Set(active);
  nextActive.add(ownerDefId);

  const definitions = declarations(ownerDefId);
  if (definitions.length > 0) {
    return [{ ownerDefId, definitions, path, virtualAnchor }];
  }

  const results: MemberOccurrence[] = [];
  for (const parentDefId of directParentsByDefId.get(ownerDefId) ?? []) {
    const edgeKey = `${ownerDefId}\0${parentDefId}`;
    results.push(
      ...collectInheritedOccurrences(
        parentDefId,
        declarations,
        [...path, parentDefId],
        virtualEdges.has(edgeKey) ? parentDefId : virtualAnchor,
        nextActive,
        budget,
      ),
    );
  }
  return results;
}

function undominatedOccurrences(occurrences: MemberOccurrence[]): MemberOccurrence[] {
  if (occurrences.length < 2 || !occurrences.some((entry) => entry.virtualAnchor))
    return occurrences;
  // Only a virtual edge below a declaration reaches the shared subobject.
  // A non-virtual base of the same type is a separate subobject.
  const hidden = new Set<string>();
  const addVirtualBases = (id: string) => {
    for (const edge of conversionParents.get(id) ?? []) {
      if (edge.isVirtual && edge.id) hidden.add(edge.id);
    }
  };
  for (const { ownerDefId } of occurrences) {
    addVirtualBases(ownerDefId);
    for (const base of ancestorsByDefId.get(ownerDefId) ?? []) addVirtualBases(base);
  }
  return occurrences.filter((entry) => !entry.virtualAnchor || !hidden.has(entry.virtualAnchor));
}

/** Types share the method lookup walk, including hiding, using declarations
 * and virtual dominance. Unlike calls on objects, reaching a type through
 * several subobjects is allowed when the declarations agree. */
export function cppInheritedTypeDeclarations(
  owner: string,
  name: string,
  own: (id: string) => SymbolDefinition | null | undefined,
): readonly SymbolDefinition[] | null {
  if (!directParentsByDefId.has(owner)) return [];
  const budget = { remaining: MAX_INHERITANCE_VISITS, truncated: false };
  const active = new Set<string>();
  let ambiguous = false;
  function declarations(id: string): SymbolDefinition[] {
    const def = id === owner ? undefined : own(id);
    if (def === null) ambiguous = true;
    const defs = def ? [def] : [];
    for (const entry of memberUsingsByDefId.get(id) ?? []) {
      // A using-declaration introduces the result of qualified lookup in
      // the nominated base, which can itself inherit or introduce the name.
      if (entry.memberName === name) defs.push(...lookup(entry.baseDefId));
    }
    return defs;
  }
  function lookup(root: string): SymbolDefinition[] {
    if (active.has(root)) {
      ambiguous = true;
      return [];
    }
    active.add(root);
    const found = collectInheritedOccurrences(root, declarations, [], undefined, new Set(), budget);
    active.delete(root);
    return undominatedOccurrences(found).flatMap((entry) => entry.definitions);
  }
  const result = lookup(owner);
  return ambiguous || budget.truncated ? null : result;
}

interface MethodLookupWalk {
  readonly active: Set<string>;
  remaining: number;
  truncated: boolean;
  conflict?: Extract<CachedInheritedLookup, { kind: 'ambiguous' }>;
}

function inheritedLookupSet(
  ownerDefId: string,
  memberName: string,
  model: SemanticModel,
  walk?: MethodLookupWalk,
): CachedInheritedLookup {
  const cacheKey = `${ownerDefId}\0${memberName}`;
  const cached = inheritedLookupCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const state: MethodLookupWalk = walk ?? {
    active: new Set(),
    remaining: MAX_INHERITANCE_VISITS,
    truncated: false,
  };
  if (state.active.has(ownerDefId)) return { kind: 'ambiguous', candidateIds: [] };
  state.active.add(ownerDefId);
  const occurrences = collectInheritedOccurrences(
    ownerDefId,
    (id) => introducedDefinitions(id, memberName, model, state),
    [],
    undefined,
    new Set(),
    state,
  );
  state.active.delete(ownerDefId);
  if (state.conflict) return state.conflict;
  if (state.truncated) return ambiguousLookup(occurrences);
  const result = classifyOccurrences(occurrences);
  inheritedLookupCache.set(cacheKey, result);
  return result;
}

function ambiguousLookup(occurrences: MemberOccurrence[]): CachedInheritedLookup {
  return {
    kind: 'ambiguous',
    candidateIds: uniqueDefinitions(occurrences.flatMap((entry) => entry.definitions)).map(
      (definition) => definition.nodeId,
    ),
  };
}

function classifyOccurrences(occurrences: MemberOccurrence[]): CachedInheritedLookup {
  if (occurrences.length === 0) return { kind: 'none' };
  const undominated = undominatedOccurrences(occurrences);
  const groups = new Map<string, MemberOccurrence[]>();
  for (const occurrence of undominated) {
    const key =
      occurrence.virtualAnchor !== undefined
        ? `virtual:${occurrence.virtualAnchor}:${occurrence.ownerDefId}`
        : `path:${occurrence.path.join('>')}:${occurrence.ownerDefId}`;
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [occurrence]);
    else bucket.push(occurrence);
  }

  if (groups.size !== 1) return ambiguousLookup(undominated);
  const first = undominated[0]!;
  return { kind: 'candidates', foundIn: first.ownerDefId, definitions: first.definitions };
}

// A declaration in the derived class hides just the matching base overload.
// Keep distinct parameter shapes and cv/ref-qualified methods in the set.
function hidesIntroducedMethod(own: SymbolDefinition, base: SymbolDefinition): boolean {
  const count = own.parameterCount;
  if (count === undefined || count !== base.parameterCount) return false;
  if (own.typeParameters?.length !== base.typeParameters?.length) return false;
  if (differentObjectRequirements([own, base])) return false;
  if (count === 0) return true;
  if (own.parameterTypes?.length !== count || base.parameterTypes?.length !== count) return false;
  return (
    own.parameterTypes.every((type, i) => type === base.parameterTypes?.[i]) &&
    parameterShapeIdTag(own.parameterTypes, own.parameterTypeClasses, true) ===
      parameterShapeIdTag(base.parameterTypes, base.parameterTypeClasses, true)
  );
}

function introducedDefinitions(
  ownerDefId: string,
  memberName: string,
  model: SemanticModel,
  state: MethodLookupWalk,
): SymbolDefinition[] {
  const own = model.methods.lookupAllByOwner(ownerDefId, memberName);
  const definitions = [...own];
  for (const entry of memberUsingsByDefId.get(ownerDefId) ?? []) {
    if (entry.memberName !== memberName) continue;
    // Qualified lookup in the nominated base can itself follow another
    // using-declaration. Share the visit budget across the complete lookup.
    const lookup = inheritedLookupSet(entry.baseDefId, memberName, model, state);
    if (lookup.kind === 'ambiguous') {
      state.conflict = lookup;
      break;
    }
    if (lookup.kind === 'candidates') {
      for (const method of lookup.definitions) {
        if (!own.some((local) => hidesIntroducedMethod(local, method))) definitions.push(method);
      }
    }
  }
  return uniqueDefinitions(definitions);
}

function uniqueDefinitions(definitions: readonly SymbolDefinition[]): SymbolDefinition[] {
  return [...new Map(definitions.map((definition) => [definition.nodeId, definition])).values()];
}

function differentObjectRequirements(methods: readonly SymbolDefinition[]): boolean {
  if (methods.length < 2) return false;
  const first = cppMethodObject(methods[0]!);
  return methods.some((method) => {
    const other = cppMethodObject(method);
    return (first?.cv ?? 'none') !== (other?.cv ?? 'none') || first?.category !== other?.category;
  });
}

/** Compare the explicit conversions before allowing a better object binding to break a tie. */
function explicitArgumentsNoWorse(
  preferred: SymbolDefinition,
  other: SymbolDefinition,
  site: ReferenceSite,
): boolean {
  if (site.arity === 0) return true;
  if (site.arity === undefined || site.argumentTypes?.length !== site.arity) return false;
  return site.argumentTypes.every((type, index) => {
    const argument = site.argumentTypeClasses?.[index];
    const left = preferred.parameterTypeClasses?.[index];
    const right = other.parameterTypeClasses?.[index];
    const leftType = preferred.parameterTypes?.[index];
    const rightType = other.parameterTypes?.[index];
    if (!type || !argument || !left || !right || !leftType || !rightType) return false;
    const leftRank = cppConversionRank(type, leftType, argument, left);
    const rightRank = cppConversionRank(type, rightType, argument, right);
    return (
      Number.isFinite(leftRank) &&
      Number.isFinite(rightRank) &&
      cppConversionRank.compare(leftRank, rightRank, argument, left, right) <= 0
    );
  });
}

function rankTiedMemberObjects(
  candidates: readonly SymbolDefinition[],
  receiver: CppImplicitObject | undefined,
  site: ReferenceSite,
): readonly SymbolDefinition[] {
  if (!receiver || candidates.length < 2) return candidates;
  return candidates.filter((candidate) => {
    const object = cppMethodObject(candidate);
    return !candidates.some((other) => {
      const otherObject = cppMethodObject(other);
      return (
        cppObjectNoWorse(otherObject, object, receiver) &&
        !cppObjectNoWorse(object, otherObject, receiver) &&
        explicitArgumentsNoWorse(other, candidate, site)
      );
    });
  });
}

function confirmSelectedMember(
  selected: SymbolDefinition,
  eligible: readonly SymbolDefinition[],
  receiver: CppImplicitObject | undefined,
  acceptsArguments: (candidate: SymbolDefinition) => boolean,
): ReceiverMemberResolution {
  if (unaddressableMemberDefs.has(selected.nodeId)) {
    return { kind: 'unknown', candidateIds: [selected.nodeId] };
  }
  const method = cppMethodObject(selected);
  // Better explicit arguments cannot compensate for a worse implicit object.
  // A competing receiver matters only when that member's other arguments fit.
  const competing =
    receiver &&
    eligible.filter(
      (candidate) =>
        !cppObjectNoWorse(method, cppMethodObject(candidate), receiver) &&
        acceptsArguments(candidate),
    );
  if (competing?.length) {
    return {
      kind: 'ambiguous',
      candidateIds: [selected, ...competing].map((candidate) => candidate.nodeId),
    };
  }
  return { kind: 'resolved', definition: selected };
}

function chooseOverload(
  candidates: readonly SymbolDefinition[],
  callsite: ReferenceSite,
  receiver: CppImplicitObject | undefined,
): ReceiverMemberResolution | undefined {
  if (candidates.length === 0) return undefined;
  const eligible = receiver
    ? candidates.filter((candidate) => cppObjectCanBind(cppMethodObject(candidate), receiver))
    : candidates;
  if (eligible.length === 0)
    return { kind: 'inapplicable', candidateIds: candidates.map((candidate) => candidate.nodeId) };
  const receiverFiltered = eligible.length !== candidates.length;
  const hooks = {
    incompatibleConversionsAreFinal: receiverFiltered,
    argumentTypeClasses: callsite.argumentTypeClasses,
    conversionRankFn: cppConversionRank,
    conversionOnlyArgTypePrefixes: CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES,
    constraintCompatibility: cppConstraintCompatibility,
  };
  const acceptsArguments = (candidate: SymbolDefinition) =>
    narrowOverloadCandidates([candidate], callsite.arity, callsite.argumentTypes, {
      ...hooks,
      incompatibleConversionsAreFinal: true,
    }).length > 0;
  // Without an object type, two otherwise viable members may swap order or
  // become inapplicable depending on the receiver's cv/ref qualification.
  if (!receiver && differentObjectRequirements(eligible)) {
    const possible = eligible.filter(acceptsArguments);
    if (differentObjectRequirements(possible)) {
      return { kind: 'unknown', candidateIds: possible.map((candidate) => candidate.nodeId) };
    }
  }
  const { candidates: explicit, unresolved } = narrowOverloads(
    eligible,
    callsite.arity,
    callsite.argumentTypes,
    hooks,
  );
  if (unresolved)
    return { kind: 'unknown', candidateIds: explicit.map((candidate) => candidate.nodeId) };
  const narrowed = rankTiedMemberObjects(explicit, receiver, callsite);
  const selected = narrowed.length === 1 ? narrowed[0] : preferCppConstraint(narrowed, callsite);
  if (selected) {
    return confirmSelectedMember(selected, eligible, receiver, acceptsArguments);
  }
  if (narrowed.length === 0)
    return { kind: 'inapplicable', candidateIds: eligible.map((candidate) => candidate.nodeId) };
  if (narrowed.length > 1 || isOverloadAmbiguousAfterNormalization(narrowed, callsite.arity)) {
    return {
      kind: 'ambiguous',
      candidateIds: narrowed.map((candidate) => candidate.nodeId),
    };
  }
  return undefined;
}

function conversionSpellings(def: SymbolDefinition): Set<string> {
  return new Set([simpleName(def), definitionQualifiedName(def).replaceAll('.', '::')]);
}

function indexConversionClasses(
  definitions: Iterable<SymbolDefinition>,
  inlineNamespaces: ReadonlySet<string>,
): void {
  conversionClassIds.clear();
  conversionParents.clear();
  accessibleBaseCache.clear();
  for (const def of definitions) {
    const names = conversionSpellings(def);
    if (inlineNamespaces.size) {
      const parts = definitionQualifiedName(def).split('.');
      let prefix = '';
      const visible = parts.filter((part, index) => {
        prefix = prefix ? prefix + '.' + part : part;
        return index === parts.length - 1 || !inlineNamespaces.has(prefix);
      });
      if (visible.length !== parts.length) names.add(visible.join('::'));
    }
    for (const name of names) {
      const prior = conversionClassIds.get(name);
      conversionClassIds.set(name, prior === undefined || prior === def.nodeId ? def.nodeId : '');
    }
  }
}

function populateResolvedHierarchy(
  graph: KnowledgeGraph,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
): void {
  const defByGraphId = new Map<string, SymbolDefinition>();
  const defById = new Map<string, SymbolDefinition>();
  const defsByFileAndName = new Map<string, SymbolDefinition[]>();
  unaddressableMemberDefs.clear();

  for (const parsed of parsedFiles) {
    recordMemberTargetCollisions(parsed, graph, nodeLookup);
    for (const def of parsed.localDefs) {
      if (!isClassLike(def.type)) continue;
      const graphId = resolveDefGraphId(parsed.filePath, def, nodeLookup);
      if (graphId === undefined) continue;
      defByGraphId.set(graphId, def);
      defById.set(def.nodeId, def);
      const names = new Set([simpleName(def), definitionQualifiedName(def)]);
      for (const name of names) {
        if (name === '') continue;
        const key = `${parsed.filePath}\0${name}`;
        const bucket = defsByFileAndName.get(key);
        if (bucket === undefined) defsByFileAndName.set(key, [def]);
        else bucket.push(def);
      }
    }
  }

  const parents = new Map<string, string[]>();
  for (const rel of graph.iterRelationshipsByType('EXTENDS')) {
    const child = defByGraphId.get(rel.sourceId);
    const parent = defByGraphId.get(rel.targetId);
    if (child === undefined || parent === undefined) continue;
    const bucket = parents.get(child.nodeId);
    if (bucket === undefined) parents.set(child.nodeId, [parent.nodeId]);
    else bucket.push(parent.nodeId);
  }
  directParentsByDefId = parents;
  ancestorsByDefId = buildAncestorClosure(parents);
  indexConversionClasses(defById.values(), cppInlineNamespaceNames(parsedFiles));
  inheritedConstructorOwners.clear();
  possibleBaseNames.clear();
  for (const [id, ancestors] of ancestorsByDefId) {
    const child = defById.get(id)!;
    for (const name of conversionSpellings(child)) {
      const bases = possibleBaseNames.get(name) ?? new Set<string>();
      for (const ancestor of ancestors)
        bases.add(definitionQualifiedName(defById.get(ancestor)!).replaceAll('.', '::'));
      possibleBaseNames.set(name, bases);
    }
  }
  inheritedLookupCache = new Map();

  const nextVirtualEdges = new Set<string>();
  const nextUsings = new Map<
    string,
    { readonly baseDefId: string; readonly memberName: string }[]
  >();
  for (const parsed of parsedFiles) {
    const captured = capturedByFile.get(parsed.filePath);
    if (captured === undefined) continue;
    for (const edge of captured.baseEdges) {
      for (const child of matchingChildren(
        parsed.filePath,
        edge.childName,
        edge.childQualifiedName,
        defsByFileAndName,
      )) {
        const parent = findCapturedParent(
          parents.get(child.nodeId) ?? [],
          edge.baseName,
          edge.baseQualifiedName,
          defById,
        );
        const links = conversionParents.get(child.nodeId) ?? [];
        links.push({
          id: parent?.nodeId,
          isVirtual: edge.isVirtual === true,
          isPublic: edge.isPublic === true,
          isProtected: edge.isProtected,
        });
        conversionParents.set(child.nodeId, links);
        if (parent && edge.isVirtual === true)
          nextVirtualEdges.add(`${child.nodeId}\0${parent.nodeId}`);
      }
    }
    for (const using of captured.memberUsings) {
      const children = matchingChildren(
        parsed.filePath,
        using.childName,
        using.childQualifiedName,
        defsByFileAndName,
      );
      for (const child of children) {
        const entry = resolveMemberUsing(child, using, defById);
        if (!entry) continue;
        const bucket = nextUsings.get(child.nodeId);
        if (bucket === undefined) nextUsings.set(child.nodeId, [entry]);
        else bucket.push(entry);
      }
    }
  }
  virtualEdges = nextVirtualEdges;
  memberUsingsByDefId = nextUsings;
}

/** Inheriting constructors requires a direct base. Other members may be
 * named through any unambiguous base of this class. */
function resolveMemberUsing(
  child: SymbolDefinition,
  using: CapturedMemberUsing,
  defById: ReadonlyMap<string, SymbolDefinition>,
) {
  const constructor = using.memberName === using.baseName;
  const candidates = constructor ? directParentsByDefId : ancestorsByDefId;
  const base = findCapturedParent(
    candidates.get(child.nodeId) ?? [],
    using.baseName,
    using.baseQualifiedName,
    defById,
  );
  if (!base) return;
  if (constructor) {
    for (const name of conversionSpellings(child)) inheritedConstructorOwners.add(name);
  }
  return { baseDefId: base.nodeId, memberName: using.memberName };
}

/** Qualified names of methods whose trailing ref/volatile qualifiers a graph ID can omit. */
function qualifiedNamesWithObjectQualifiers(parsed: ParsedFile): Set<string> {
  const names = new Set<string>();
  for (const def of parsed.localDefs) {
    if (def.type !== 'Method' || !def.qualifiedName) continue;
    const object = cppMethodObject(def);
    if (object?.category || object?.cv.includes('volatile')) names.add(def.qualifiedName);
  }
  return names;
}

function groupMethodsByGraphId(
  parsed: ParsedFile,
  names: ReadonlySet<string>,
  nodeLookup: GraphNodeLookup,
): Map<string, SymbolDefinition[]> {
  const groups = new Map<string, SymbolDefinition[]>();
  for (const def of parsed.localDefs) {
    if (def.type !== 'Method' || !def.qualifiedName || !names.has(def.qualifiedName)) continue;
    const id = resolveDefGraphId(parsed.filePath, def, nodeLookup);
    if (!id) continue;
    const group = groups.get(id);
    if (group) group.push(def);
    else groups.set(id, [def]);
  }
  return groups;
}

/** Mark every member of a colliding group except the one declaration the graph node represents. */
function markUnrepresentedMembers(
  graph: KnowledgeGraph,
  id: string,
  group: readonly SymbolDefinition[],
): void {
  const props = graph.getNode(id)?.properties;
  const represented = group.filter((def) => {
    const start = def.declarationRange;
    return (
      start &&
      props?.startLine === start.startLine - 1 &&
      (props.startColumn === undefined || props.startColumn === start.startCol)
    );
  });
  for (const def of group) {
    if (represented.length !== 1 || def !== represented[0]) unaddressableMemberDefs.add(def.nodeId);
  }
}

/** Some method graph IDs omit trailing ref/volatile qualifiers. A lexical
 * winner can only name that graph node if it represents the same declaration. */
function recordMemberTargetCollisions(
  parsed: ParsedFile,
  graph: KnowledgeGraph,
  nodeLookup: GraphNodeLookup,
): void {
  const names = qualifiedNamesWithObjectQualifiers(parsed);
  if (!names.size) return;
  for (const [id, group] of groupMethodsByGraphId(parsed, names, nodeLookup)) {
    if (differentObjectRequirements(group)) markUnrepresentedMembers(graph, id, group);
  }
}

function baseNames(
  childName: string,
  childQualifiedName: string,
  baseName: string,
  baseQualifiedName: string,
) {
  return {
    childName,
    ...(childQualifiedName !== childName ? { childQualifiedName } : {}),
    baseName,
    ...(baseQualifiedName !== baseName ? { baseQualifiedName } : {}),
  };
}

function captureBaseEdges(
  baseClause: SyntaxNode,
  childName: string,
  childQualifiedName: string,
  output: CapturedBaseEdge[],
): void {
  const defaultAccess = baseClause.parent?.type === 'struct_specifier' ? 'public' : 'private';
  let access = defaultAccess;
  let isVirtual = false;
  for (let i = 0; i < baseClause.childCount; i++) {
    const child = baseClause.child(i);
    if (!child) continue;
    switch (child.type) {
      case ',':
        access = defaultAccess;
        isVirtual = false;
        break;
      case 'virtual':
        isVirtual = true;
        break;
      case 'access_specifier':
        access = child.text;
        break;
      case 'type_identifier':
      case 'template_type':
      case 'qualified_identifier': {
        const baseQualifiedName = qualifiedTypeName(child.text);
        const baseName = baseQualifiedName.split('.').at(-1) ?? '';
        if (!baseName) break;
        output.push({
          ...baseNames(childName, childQualifiedName, baseName, baseQualifiedName),
          isVirtual,
          isPublic: access === 'public',
          ...(access === 'protected' && { isProtected: true }),
        });
        break;
      }
    }
  }
}

function parseMemberUsing(
  node: SyntaxNode,
  childName: string,
  childQualifiedName: string,
): CapturedMemberUsing | undefined {
  const qualified = node.namedChildren.find((child) => child.type === 'qualified_identifier');
  if (qualified === undefined) return undefined;
  const parts = splitQualifiedSegments(qualified.text);
  if (parts.length < 2) return undefined;
  const memberName = stripTemplateSuffix(parts.at(-1) ?? '');
  const baseParts = parts.slice(0, -1).map(stripTemplateSuffix).filter(Boolean);
  const baseName = baseParts.at(-1) ?? '';
  const baseQualifiedName = baseParts.join('.');
  if (baseName === '' || memberName === '') return undefined;
  return { ...baseNames(childName, childQualifiedName, baseName, baseQualifiedName), memberName };
}

function classNameOf(node: SyntaxNode): string {
  const name = node.childForFieldName?.('name');
  return name === null || name === undefined ? '' : trailingIdentifier(name.text);
}

function classQualifiedNameOf(node: SyntaxNode): string {
  const parts = [classNameOf(node)];
  let current = node.parent;
  while (current !== null) {
    if (current.type === 'class_specifier' || current.type === 'struct_specifier') {
      const name = classNameOf(current);
      if (name !== '') parts.unshift(name);
    } else if (current.type === 'namespace_definition') {
      const name = current.childForFieldName?.('name');
      if (name !== null && name !== undefined) {
        parts.unshift(
          ...splitQualifiedSegments(name.text).map(stripTemplateSuffix).filter(Boolean),
        );
      }
    }
    current = current.parent;
  }
  return parts.filter(Boolean).join('.');
}

function directChildOfType(node: SyntaxNode, type: string): SyntaxNode | null {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child?.type === type) return child;
  }
  return null;
}

function trailingIdentifier(value: string): string {
  return stripTemplateSuffix(splitQualifiedSegments(value).at(-1) ?? '');
}

function qualifiedTypeName(value: string): string {
  return splitQualifiedSegments(value).map(stripTemplateSuffix).filter(Boolean).join('.');
}

function splitQualifiedSegments(value: string): string[] {
  const parts: string[] = [];
  let angleDepth = 0;
  let segmentStart = 0;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '<') angleDepth++;
    else if (char === '>' && angleDepth > 0) angleDepth--;
    else if (char === ':' && value[i + 1] === ':' && angleDepth === 0) {
      const segment = value.slice(segmentStart, i).trim();
      if (segment !== '') parts.push(segment);
      segmentStart = i + 2;
      i++;
    }
  }
  const tail = value.slice(segmentStart).trim();
  if (tail !== '') parts.push(tail);
  return parts;
}

function stripTemplateSuffix(value: string): string {
  const templateStart = value.indexOf('<');
  return (templateStart >= 0 ? value.slice(0, templateStart) : value).trim();
}

function simpleName(def: SymbolDefinition): string {
  return def.qualifiedName?.split('.').at(-1) ?? '';
}

function definitionQualifiedName(def: SymbolDefinition): string {
  const name = def.qualifiedName ?? '';
  if (name === '' || def.namespacePrefix === undefined || def.namespacePrefix === '') return name;
  return name.startsWith(`${def.namespacePrefix}.`) ? name : `${def.namespacePrefix}.${name}`;
}

function matchingChildren(
  filePath: string,
  childName: string,
  childQualifiedName: string | undefined,
  defsByFileAndName: ReadonlyMap<string, readonly SymbolDefinition[]>,
): readonly SymbolDefinition[] {
  if (childQualifiedName !== undefined) {
    const qualified = defsByFileAndName.get(`${filePath}\0${childQualifiedName}`) ?? [];
    if (qualified.length > 0) return qualified;
  }
  const simple = defsByFileAndName.get(`${filePath}\0${childName}`) ?? [];
  return simple.length === 1 ? simple : [];
}

function findCapturedParent(
  parentIds: Iterable<string>,
  baseName: string,
  baseQualifiedName: string | undefined,
  defById: ReadonlyMap<string, SymbolDefinition>,
): SymbolDefinition | undefined {
  let match: SymbolDefinition | undefined;
  for (const id of parentIds) {
    const definition = defById.get(id);
    if (!definition) continue;
    if (baseQualifiedName !== undefined) {
      const name = definitionQualifiedName(definition);
      if (name !== baseQualifiedName && !name.endsWith(`.${baseQualifiedName}`)) continue;
    } else if (simpleName(definition) !== baseName) continue;
    if (match) return;
    match = definition;
  }
  return match;
}

function buildAncestorClosure(
  parents: ReadonlyMap<string, readonly string[]>,
): Map<string, ReadonlySet<string>> {
  const closure = new Map<string, ReadonlySet<string>>();
  const visiting = new Set<string>();

  const ancestorsOf = (defId: string): ReadonlySet<string> => {
    const cached = closure.get(defId);
    if (cached !== undefined) return cached;
    if (visiting.has(defId)) return new Set();
    visiting.add(defId);
    const ancestors = new Set<string>();
    for (const parent of parents.get(defId) ?? []) {
      ancestors.add(parent);
      for (const ancestor of ancestorsOf(parent)) ancestors.add(ancestor);
    }
    visiting.delete(defId);
    closure.set(defId, ancestors);
    return ancestors;
  };

  for (const defId of parents.keys()) ancestorsOf(defId);
  return closure;
}

function isAncestor(ancestorDefId: string, descendantDefId: string): boolean {
  return ancestorsByDefId.get(descendantDefId)?.has(ancestorDefId) === true;
}
