import {
  soleBindingDefinition,
  type SourcePosition,
  type TypeRef,
  type MixedChainStep,
  type ParsedFile,
  type Scope,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { bindsTypeParameter, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { publishedTypeMember } from '../../scope-resolution/scope/published-namespace-member.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { MAX_CHAIN_DEPTH } from '../../utils/call-analysis.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { canonicalTypeScriptName, literalMethodName, isArrayElementIndex } from './identifiers.js';
import { resolveTsTarget } from './import-target.js';
import { indexedInvocationFiles, registerIndexedInvocations } from './indexed-invocations.js';
import { declarationScope } from './module-kind.js';
import { tupleElement, tupleElements, writtenArrayElement } from './tuple-elements.js';
import { isNamedType, tsAppliedName } from './interpret.js';

const INDEX_SIGNATURE_BODIES = new Set(['interface_body', 'object_type', 'class_body']);
const DECLARATION_WRAPPERS = new Set([
  'export_statement',
  'expression_statement',
  'ambient_declaration',
]);

export type IndexKeyType = 'number' | 'string' | 'symbol';
export interface IndexProperty {
  name: string;
  value?: string;
}
export interface IndexSignature {
  tuple?: readonly string[];
  /** Array aliases expose their element under numeric keys. A named array can be shadowed. */
  array?: true | 'Array' | 'ReadonlyArray';
  key?: IndexKeyType;
  enumKeys?: readonly string[];
  mappedKey?: string;
  base?: string;
  value?: string;
  namedProperties?: IndexProperty[];
  /** Declarations in separately written module or namespace bodies may merge. */
  mergeRegion?: string;
}
export type IndexSignatures = Record<string, IndexSignature>;
type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
type Context = NonNullable<IndexRoute['declarationContext']>;
type DeclarationContext = Pick<Context, 'scope' | 'indexes' | 'position'>;
interface DeclaredSignature extends IndexSignature {
  def: SymbolDefinition;
  scope: ScopeId;
}
const signaturesByTree = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  Map<string, DeclaredSignature>
>();

export function indexKeyType(spelling: string | undefined): IndexKeyType | undefined {
  if (spelling === 'number' || spelling === 'string' || spelling === 'symbol') return spelling;
}

function arrayAlias(value: SyntaxNode): IndexSignature | undefined {
  if (value.type === 'generic_type') {
    const name = value.childForFieldName('name')?.text;
    if (name !== 'Array' && name !== 'ReadonlyArray') return;
    const args = typeApplicationArguments(value.text);
    const element = args?.length === 1 && tupleElement(args, 0);
    if (element) return { key: 'number', array: name, value: element };
  }
  if (value.type === 'array_type' || value.type === 'readonly_type') {
    const element = writtenArrayElement(value.text);
    if (element) return { key: 'number', array: true, value: element };
  }
}

/** Inherited members or a second call/index signature may change the result. */
function soleIndexSignature(declaration: SyntaxNode): IndexSignature | undefined {
  const body = declaration.childForFieldName('body') ?? declaration.childForFieldName('value');
  if (body?.type === 'tuple_type' || body?.type === 'readonly_type') {
    const tuple = tupleElements(body.text);
    if (tuple) return { tuple };
  }
  if (!body) return;
  if (!INDEX_SIGNATURE_BODIES.has(body.type)) return arrayAlias(body);
  const heritage = declaration.namedChildren.find(
    (n) => n.type === 'extends_type_clause' || n.type === 'class_heritage',
  );
  if (heritage) return inheritedIndexSignature(declaration, heritage, body);
  const mapped = mappedIndexSignature(body);
  if (mapped) return mapped;
  return signatureFromMembers(body);
}

/** Forward unchanged type parameters through a single, empty interface extension. */
function inheritedIndexSignature(
  declaration: SyntaxNode,
  heritage: SyntaxNode,
  body: SyntaxNode,
): IndexSignature | undefined {
  if (declaration.type !== 'interface_declaration' || body.namedChildren.some((n) => !n.isExtra))
    return;
  const parents = heritage.namedChildren.filter((n) => !n.isExtra);
  if (parents.length !== 1) return;
  const base = parents[0];
  const parameters =
    declaration.childForFieldName('type_parameters')?.namedChildren.filter((n) => !n.isExtra) ?? [];
  if (base.type === 'type_identifier' && !parameters.length)
    return { base: canonicalTypeScriptName(base.text) };
  const name = base.childForFieldName('name'),
    args = base.childForFieldName('type_arguments')?.namedChildren.filter((n) => !n.isExtra);
  if (
    base.type !== 'generic_type' ||
    name?.type !== 'type_identifier' ||
    args?.length !== parameters.length
  )
    return;
  if (
    args.every(
      (a, i) =>
        a.type === 'type_identifier' && a.text === parameters[i].childForFieldName('name')?.text,
    )
  )
    return { base: canonicalTypeScriptName(name.text) };
}

function mappedIndexSignature(body: SyntaxNode): IndexSignature | undefined {
  const members = body.namedChildren.filter((n) => !n.isExtra);
  if (members.length !== 1 || members[0].type !== 'index_signature') return;
  const item = members[0],
    clause = item.namedChildren.find((n) => n.type === 'mapped_type_clause');
  const domain = clause?.childForFieldName('type');
  if (
    domain?.type !== 'type_identifier' ||
    clause.childForFieldName('alias') ||
    item.childForFieldName('type')?.type !== 'type_annotation'
  )
    return;
  const value = resultSpelling(item);
  if (value) return { mappedKey: canonicalTypeScriptName(domain.text), value };
}

function memberName(node: SyntaxNode): string | undefined {
  const name = node.childForFieldName('name');
  if (name?.type === 'property_identifier') return canonicalTypeScriptName(name.text);
  return literalMethodName(name);
}

function isNamedProperty(node: SyntaxNode): boolean {
  if (node.type !== 'property_signature' && node.type !== 'method_signature') return false;
  return memberName(node) !== undefined;
}

function resultSpelling(member: SyntaxNode): string | undefined {
  const value = member.childForFieldName('type')?.lastNamedChild;
  if (value?.type === 'type_identifier' || value?.type === 'predefined_type')
    return canonicalTypeScriptName(value.text);
}

function signatureFromMembers(body: SyntaxNode): IndexSignature | undefined {
  const members = body.namedChildren.filter((child) => child.type !== 'comment');
  const signature = members.find((child) => child.type === 'index_signature');
  const properties = members.filter((member) => member !== signature);
  if (properties.some((member) => !isNamedProperty(member))) return;
  const key = indexKeyType(signature?.childForFieldName('index_type')?.text);
  if (signature && !key) return;
  // A numeric property can be declared on its own, without an index signature.
  if (
    !signature &&
    !properties.some((member) => {
      const name = memberName(member);
      return name !== undefined && String(Number(name)) === name;
    })
  )
    return;
  const fact: IndexSignature = signature ? { key, value: resultSpelling(signature) } : {};
  if (properties.length) {
    fact.namedProperties = properties.map((member) => ({
      name: memberName(member),
      value: member.type === 'property_signature' ? resultSpelling(member) : undefined,
    }));
  }
  return fact;
}

function enclosingMergeRegion(declaration: SyntaxNode): string | undefined {
  let statement = declaration;
  while (statement.parent && DECLARATION_WRAPPERS.has(statement.parent.type)) {
    statement = statement.parent;
  }
  if (statement.parent?.type !== 'statement_block') return;
  const owner = statement.parent.parent;
  if (owner?.type === 'ambient_declaration') return 'global';
  if (owner?.type !== 'internal_module' && owner?.type !== 'module') return;
  const name = owner.childForFieldName('name');
  if (name?.type === 'string') return 'external:' + (literalMethodName(name) ?? '');
  if (name) return `${enclosingMergeRegion(owner) ?? ''}.${canonicalTypeScriptName(name.text)}`;
}

export function recordIndexSignature(
  nodes: Readonly<Record<string, SyntaxNode>>,
  facts: IndexSignatures | undefined,
): IndexSignatures | undefined {
  const declaration =
    nodes['@declaration.interface'] ??
    nodes['@declaration.type_alias'] ??
    nodes['@declaration.class'];
  if (!declaration) return facts;
  const signature = soleIndexSignature(declaration);
  const mergeRegion = enclosingMergeRegion(declaration);
  if (!signature && !mergeRegion) return facts;
  facts ??= {};
  facts[`${declaration.startPosition.row + 1}:${declaration.startPosition.column}`] = {
    ...signature,
    ...(mergeRegion && { mergeRegion }),
  };
  return facts;
}

export function recordEnumIndexKeys(
  node: SyntaxNode,
  values: readonly [string, string | number][],
  facts?: IndexSignatures,
): IndexSignatures | undefined {
  const members = node.childForFieldName('body')?.namedChildren.filter((child) => !child.isExtra);
  if (!members?.length || members.length !== values.length) return facts;
  facts ??= {};
  facts[`${node.startPosition.row + 1}:${node.startPosition.column}`] = {
    enumKeys: values.map(([, value]) => String(value)),
    mergeRegion: enclosingMergeRegion(node),
  };
  return facts;
}

const signatureDeclarations = new Set(['TypeAlias', 'Interface', 'Class', 'Enum']);

function declaredSignatures(file: ParsedFile): DeclaredSignature[] {
  const facts = declarationScope(file.captureSideChannel)?.indexSignatures;
  if (!facts) return [];
  const declarations: DeclaredSignature[] = [];
  for (const scope of file.scopes) {
    for (const def of scope.ownedDefs) {
      const at = def.declarationRange;
      if (!at || !signatureDeclarations.has(def.type)) continue;
      const fact = facts[`${at.startLine}:${at.startCol}`];
      if (
        fact &&
        (fact.key ||
          fact.namedProperties ||
          fact.enumKeys ||
          fact.mappedKey ||
          fact.base ||
          fact.tuple)
      )
        declarations.push({ ...fact, def, scope: scope.id });
    }
  }
  return declarations;
}

const simpleName = (def: SymbolDefinition) =>
  def.qualifiedName?.slice(def.qualifiedName.lastIndexOf('.') + 1);

interface MergeSpace {
  id: string;
  externalModule?: boolean;
  augmentation?: string;
}

function declarationSpace(file: ParsedFile, host: Scope, def: SymbolDefinition): MergeSpace {
  const facts = declarationScope(file.captureSideChannel);
  const at = def.declarationRange;
  const region = at && facts?.indexSignatures?.[`${at.startLine}:${at.startCol}`]?.mergeRegion;
  if (region?.startsWith('external:'))
    return { id: host.id, augmentation: region.slice('external:'.length) };
  if (region?.startsWith('global')) return { id: region };
  if (region) return { id: `${facts?.script ? 'global' : file.filePath}${region}` };
  if (host.kind !== 'Module') return { id: host.id };
  return facts?.script ? { id: 'global' } : { id: host.id, externalModule: true };
}

interface DeclarationCounts {
  seen: Map<string, string>;
  merged: Set<string>;
  filePaths: ReadonlySet<string>;
  external: Map<string, SymbolDefinition[]>;
  augmentations: Map<string, Set<string | null>>;
}

function countDeclaration(
  tally: DeclarationCounts,
  def: SymbolDefinition,
  name: string,
  space: MergeSpace,
): void {
  const key = `${space.id}\0${name}`;
  const previous = tally.seen.get(key);
  if (previous) {
    tally.merged.add(previous);
    tally.merged.add(def.nodeId);
  } else tally.seen.set(key, def.nodeId);
  if (space.augmentation !== undefined) {
    const targets = tally.augmentations.get(name) ?? new Set<string | null>();
    targets.add(
      resolveTsTarget(space.augmentation, {
        fromFile: def.filePath,
        allFilePaths: tally.filePaths,
      }),
    );
    tally.augmentations.set(name, targets);
    tally.merged.add(def.nodeId);
  } else if (space.externalModule && def.isExported !== false) {
    const candidates = tally.external.get(name) ?? [];
    candidates.push(def);
    tally.external.set(name, candidates);
  }
}

function countFileDeclarations(
  file: ParsedFile,
  names: ReadonlySet<string>,
  tally: DeclarationCounts,
): void {
  // Most files declare no matching type, so build the scope lookup on demand.
  let scopes: ReadonlyMap<ScopeId, Scope> | undefined;
  for (const scope of file.scopes) {
    for (const def of scope.ownedDefs) {
      if (!signatureDeclarations.has(def.type)) continue;
      const name = simpleName(def);
      if (!name || !names.has(name)) continue;
      let host = scope;
      if (scope.kind === 'Class' && scope.parent) {
        scopes ??= new Map(file.scopes.map((entry) => [entry.id, entry]));
        host = scopes.get(scope.parent) ?? scope;
      }
      countDeclaration(tally, def, name, declarationSpace(file, host, def));
    }
  }
}

/** A function or ordinary block owns its declarations, including inside a script file.
 * An external module augmentation can add members to an exported interface in another file. */
function countDeclarations(files: readonly ParsedFile[], names: ReadonlySet<string>): Set<string> {
  const tally: DeclarationCounts = {
    seen: new Map(),
    merged: new Set(),
    external: new Map(),
    augmentations: new Map(),
    filePaths: new Set(files.map((file) => file.filePath)),
  };
  for (const file of files) countFileDeclarations(file, names, tally);
  for (const [name, targets] of tally.augmentations) {
    for (const def of tally.external.get(name) ?? []) {
      if (targets.has(null) || targets.has(def.filePath)) tally.merged.add(def.nodeId);
    }
  }
  return tally.merged;
}

export function indexTsSignatures(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  const signatures = files.flatMap(declaredSignatures);
  const names = new Set(signatures.flatMap(({ def }) => simpleName(def) ?? []));
  const invocations = indexedInvocationFiles(files, names);
  if (!names.size) return;
  const merged = countDeclarations(files, names);
  if (invocations) registerIndexedInvocations(indexes.scopeTree, invocations, merged);
  const byId = new Map<string, DeclaredSignature>();
  for (const signature of signatures) {
    if (!merged.has(signature.def.nodeId)) byId.set(signature.def.nodeId, signature);
  }
  signaturesByTree.set(indexes.scopeTree, byId);
}

export function uniqueDeclaration(
  name: string,
  context: DeclarationContext,
): SymbolDefinition | undefined {
  const { scope, indexes, position } = context;
  const dot = name.indexOf('.');
  const root = dot < 0 ? name : name.slice(0, dot);
  const claim = lookupNameClaim(scope, root, indexes, { purpose: 'type', position });
  if (dot < 0) return soleBindingDefinition(claim.bindings);
  if (!isNamedType(name) || bindsTypeParameter(scope, root, indexes)) return;
  return publishedTypeMember(claim, name.slice(dot + 1).split('.'), indexes);
}

/** A named array alias may instead forward to a local class of that name.
 * Follow it only if the element parameter passes through unchanged. */
function signatureBase(signature: DeclaredSignature, indexes: ScopeResolutionIndexes) {
  const { array, scope, def } = signature;
  if (!array || array === true) return signature.base;
  if (bindsTypeParameter(scope, array, indexes)) return null;
  const claim = lookupNameClaim(scope, array, indexes, {
    purpose: 'type',
    position: def.declarationRange,
  });
  if (claim.status === 'absent') return;
  const parameters = def.typeParameters;
  return parameters?.length === 1 && parameters[0].name === signature.value ? array : null;
}

export function boundIndexSignature(
  name: string,
  context: DeclarationContext,
): DeclaredSignature | undefined {
  const signatures = signaturesByTree.get(context.indexes.scopeTree);
  if (!signatures?.size) return;
  let declaration = uniqueDeclaration(name, context);
  const seen = new Set<string>();
  while (declaration && !seen.has(declaration.nodeId)) {
    seen.add(declaration.nodeId);
    const signature = signatures.get(declaration.nodeId);
    if (!signature) return;
    const extended = signatureBase(signature, context.indexes);
    if (extended === null) return;
    if (!extended) return signature;
    const base = uniqueDeclaration(extended, {
      ...context,
      scope: signature.scope,
      position: signature.def.declarationRange,
    });
    if ((base?.typeParameters?.length ?? 0) !== (signature.def.typeParameters?.length ?? 0)) return;
    declaration = base;
  }
}

export function builtInContainer(
  name: string,
  source: TypeRef,
  indexes: ScopeResolutionIndexes,
): boolean {
  const lookup = { purpose: 'type' as const, position: source.lookupPosition };
  return (
    !bindsTypeParameter(source.declaredAtScope, name, indexes) &&
    lookupNameClaim(source.declaredAtScope, name, indexes, lookup).status === 'absent' &&
    // Following a local constructor alias can replace constructor-inferred
    // with assignment-inferred while retaining the original spelling.
    ((source.source !== 'constructor-inferred' && source.source !== 'assignment-inferred') ||
      lookupNameClaim(source.declaredAtScope, name, indexes, { ...lookup, purpose: 'value' })
        .status === 'absent')
  );
}

function arrayElement(
  spelling: string,
  source: TypeRef,
  indexes: ScopeResolutionIndexes,
): string | undefined {
  if (spelling.endsWith('[]')) return writtenArrayElement(spelling);
  const name = /^(Array|ReadonlyArray)\s*</u.exec(spelling)?.[1];
  if (!name || !builtInContainer(name, source, indexes)) return;
  const args = typeApplicationArguments(spelling);
  if (args?.length === 1) return tupleElement(args, 0);
}

export function atSource(
  binding: TypeRef,
  source: Pick<TypeRef, 'declaredAtScope' | 'lookupPosition'>,
  rawName: string,
): TypeRef {
  const optional = rawName.endsWith('?');
  return {
    ...binding,
    rawName: optional ? rawName.slice(0, -1) : rawName,
    declaredSpelling: optional ? rawName : undefined,
    declaredAtScope: source.declaredAtScope,
    lookupPosition: source.lookupPosition,
    lookupPurpose: 'type',
  };
}

/** Read an alias at its declaration. Its element names may be shadowed at the use site. */
export function projectedSlot(
  binding: TypeRef,
  source: TypeRef,
  spelling: string,
  index: number,
  rest: boolean,
  indexes: ScopeResolutionIndexes,
  projection?: {
    inlineTuples?: Map<string, readonly string[]>;
    indexed: boolean;
    slots?: readonly string[];
  },
): TypeRef | undefined {
  const inlineTuples = projection?.inlineTuples;
  const indexed = projection?.indexed;
  function projectedTuple(name: string) {
    const array = arrayElement(name, source, indexes);
    if (array)
      return bindsTypeParameter(source.declaredAtScope, array, indexes) ? undefined : array;
    if (bindsTypeParameter(source.declaredAtScope, name, indexes)) return;
    const signature = boundIndexSignature(tsAppliedName(name) ?? name, {
      scope: source.declaredAtScope,
      position: source.lookupPosition,
      indexes,
    });
    if (!signature) return;
    if (
      (signature.array || (indexed && signature.key === 'number' && !signature.namedProperties)) &&
      signature.value
    ) {
      const parameter =
        signature.def.typeParameters?.findIndex(({ name }) => name === signature.value) ?? -1;
      if (parameter >= 0) return typeApplicationArguments(name)?.[parameter];
    } else if (!signature.tuple || signature.def.typeParameters?.length) return;
    source = {
      ...source,
      declaredAtScope: signature.scope,
      lookupPosition: signature.def.declarationRange,
    };
    return signature.tuple ?? signature.value;
  }
  const prior = inlineTuples?.get(spelling);
  const elements = prior ?? tupleElements(spelling);
  if (!prior && elements) inlineTuples?.set(spelling, elements);
  const slots = projection?.slots ?? elements ?? projectedTuple(spelling);
  if (!slots) return;
  if (typeof slots === 'string') return atSource(binding, source, rest ? spelling : slots);
  const element = tupleElement(slots, index, rest, projectedTuple);
  if (!element) return;
  const result = atSource(binding, source, element);
  if (!bindsTypeParameter(source.declaredAtScope, result.rawName, indexes)) return result;
}

export function tupleIndex(token: string | undefined): number | undefined {
  if (!token?.startsWith('p:')) return;
  const index = token.slice(2);
  if (/^(0|[1-9]\d*)$/u.test(index) && isArrayElementIndex(Number(index))) return Number(index);
}

/** Nested indexes may select a type private to the tuple declaration. A public
 * spelling at the call site cannot identify it. Follow only exact positions
 * and leave formal slots to the regular use-site substitution path. */
export function declaredTupleOwner(
  receiver: TypeRef,
  steps: readonly MixedChainStep[],
  indexes: ScopeResolutionIndexes,
) {
  const name = tsAppliedName(receiver.declaredSpelling ?? receiver.rawName) ?? receiver.rawName;
  if (bindsTypeParameter(receiver.declaredAtScope, name, indexes)) return;
  const signature = boundIndexSignature(name, {
    scope: receiver.declaredAtScope,
    position: receiver.lookupPosition,
    indexes,
  });
  if (!signature?.tuple) return;
  let source: TypeRef = {
    ...receiver,
    declaredAtScope: signature.scope,
    lookupPosition: signature.def.declarationRange,
  };
  for (const [depth, step] of steps.entries()) {
    if (step.kind !== 'index' || step.operand?.kind !== 'literal') return;
    const token = step.operand.value;
    const index = tupleIndex(token.replace(/^n:(?:optional:)?/u, ''));
    if (index === undefined) return;
    const next = projectedSlot(receiver, source, source.rawName, index, false, indexes, {
      indexed: true,
      slots: depth === 0 ? signature.tuple : undefined,
    });
    if (!next || (next.declaredSpelling?.endsWith('?') && !token.startsWith('n:optional:'))) return;
    if (signature.def.typeParameters?.some((p) => p.name === next.rawName)) return;
    source = next;
  }
  const def = uniqueDeclaration(tsAppliedName(source.rawName) ?? source.rawName, {
    scope: source.declaredAtScope,
    position: source.lookupPosition,
    indexes,
  });
  if (def?.type === 'Class' || def?.type === 'Interface')
    return { def, declaredSpelling: source.rawName };
}

/** The final indexed result may be private to the signature's module.
 * Save the definition at the same source site used by the validation pass. */
export const indexedOwners = new WeakMap<
  SourcePosition,
  { def: SymbolDefinition; declaredSpelling: string }
>();

/** The next subscript reads the slot at the use site. Rebind each slot independently
 * so an inaccessible sibling cannot hide a known type or capture a local namesake. */
export function signatureTuple(
  signature: DeclaredSignature,
  container: string,
  context: Context,
  tuple: readonly string[],
  remaining = MAX_CHAIN_DEPTH,
): string | undefined {
  if (!remaining) return;
  const slots = tuple.map((part) => {
    const rest = part.startsWith('...');
    const optional = part.endsWith('?');
    const type = part.slice(rest ? 3 : 0, optional ? -1 : undefined);
    const slot = signatureElement(signature, container, context, type, undefined, remaining - 1);
    if (rest) return '...' + (slot ?? (writtenArrayElement(type) ? 'unknown[]' : ''));
    return (slot ?? 'unknown') + (optional ? '?' : '');
  });
  return '[' + slots.join(', ') + ']';
}

export function signatureElement(
  signature: DeclaredSignature,
  container: string,
  context: Context,
  value: string | undefined,
  selectedMember?: string,
  remaining = MAX_CHAIN_DEPTH,
): string | undefined {
  const { def } = signature;
  if (!value) return;
  const array = writtenArrayElement(value);
  if (array) {
    if (!remaining) return;
    const element = signatureElement(
      signature,
      container,
      context,
      array,
      undefined,
      remaining - 1,
    );
    return element && element + '[]';
  }
  const tuple = tupleElements(value);
  if (tuple) return signatureTuple(signature, container, context, tuple, remaining);
  const parameter =
    def.typeParameters?.findIndex(({ name }) => canonicalTypeScriptName(name) === value) ?? -1;
  if (parameter >= 0) return typeApplicationArguments(container)?.[parameter];
  // The shared field walk will resolve this spelling at the container declaration. A
  // concrete result type from another declaration must denote the same symbol there.
  const result = uniqueDeclaration(tsAppliedName(value) ?? value, {
    ...context,
    scope: signature.scope,
    position: def.declarationRange,
  });
  if (!result) return;
  if (
    selectedMember &&
    context.useSite.atRange &&
    (result.type === 'Class' || result.type === 'Interface')
  )
    indexedOwners.set(context.useSite.atRange, { def: result, declaredSpelling: value });
  const spellings = [value, ...(typeApplicationArguments(container) ?? [])];
  return spellings.find(
    (name) => uniqueDeclaration(tsAppliedName(name) ?? name, context)?.nodeId === result.nodeId,
  );
}
