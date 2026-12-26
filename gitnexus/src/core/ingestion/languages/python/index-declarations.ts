import { indexOnlyElementType } from '../../type-extractors/shared.js';
import {
  rangesOverlap,
  type IndexOperand,
  type ParsedFile,
  type ParsedImport,
  type ScopeTree,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { MAPPING_CONTAINERS, SINGLE_ARG_CONTAINERS } from './interpret.js';

const MAPPINGS: ReadonlySet<string> = new Set([...MAPPING_CONTAINERS, 'defaultdict', 'ChainMap']);

// Iteration alone cannot establish that xs[key] returns an element.
// Workspace classes supply their own evidence through __getitem__.
export const INDEXED_CONTAINERS: ReadonlySet<string> = new Set([
  ...MAPPINGS,
  'list',
  'List',
  'tuple',
  'Tuple',
  'Sequence',
  'MutableSequence',
  'deque',
  'Deque',
]);

const ITERABLE_CONTAINERS = new Set([...INDEXED_CONTAINERS, ...SINGLE_ARG_CONTAINERS]);

/** The container a possibly qualified name spells, whatever it was imported from. */
export function pythonIterableContainer(name: string): string | undefined {
  const leaf = name.slice(name.lastIndexOf('.') + 1);
  return ITERABLE_CONTAINERS.has(leaf) ? leaf : undefined;
}

/** Whether a name from {@link pythonStandardContainer} maps keys to values. */
export function isPythonMappingContainer(standardName: string): boolean {
  return MAPPINGS.has(standardName.slice(standardName.lastIndexOf('.') + 1));
}

/** Any applied class can define __getitem__. Look it up before reading type arguments. */
export function pythonIndexedTypeName(spelling: string): string | undefined {
  const open = spelling.indexOf('[');
  if (open > 0) return spelling.slice(0, open).trim() || undefined;
}

const LITERAL_MEMBER_VALUES = new Set(['integer', 'string', 'true', 'false']);

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
type Context = NonNullable<IndexRoute['declarationContext']>;
type Use = Context['useSite'];
const STANDARD_CONTAINER_MODULES = new Set([
  'builtins',
  'typing',
  'typing_extensions',
  'collections',
  'collections.abc',
]);
// An unresolved named import retains its exported name but loses its module
// on the finalized edge. Keep the source statement for the exact binding.
type ContainerImport = Extract<ParsedImport, { kind: 'named' | 'alias' }>;
const containerImports = new WeakMap<ScopeTree, Map<string, readonly ContainerImport[]>>();

function isContainerImport(imp: ParsedImport): imp is ContainerImport {
  return (
    (imp.kind === 'named' || imp.kind === 'alias') &&
    STANDARD_CONTAINER_MODULES.has(imp.targetRaw) &&
    ITERABLE_CONTAINERS.has(imp.importedName)
  );
}

type Annotation = Pick<Context, 'indexes' | 'scope' | 'position'>;

/** Use the same import proof for qualified lookup and for the element fold. */
export function pythonStandardContainer(
  name: string,
  context?: Annotation,
  access: 'index' | 'iteration' = 'index',
): string | undefined {
  const allowed = access === 'iteration' ? ITERABLE_CONTAINERS : INDEXED_CONTAINERS;
  const dot = name.lastIndexOf('.');
  const leaf = name.slice(dot + 1);
  if (dot >= 0 && !allowed.has(leaf)) return;
  const unbound = allowed.has(name) ? name : undefined;
  if (!context) return unbound;
  const { scope, indexes, position } = context;
  const claim = lookupNameClaim(scope, name.split('.', 1)[0], indexes, {
    position,
    purpose: 'type',
  });
  if (claim.claims.length === 0) return unbound;
  const edge = claim.imports[0];
  if (
    claim.claims.length !== 1 ||
    claim.claims[0].kind !== 'import' ||
    claim.imports.length !== 1 ||
    edge.targetFile !== null ||
    !edge.targetExportedName
  )
    return;
  if (dot >= 0) {
    if (edge.kind !== 'namespace') return;
    const module = edge.targetExportedName + name.slice(name.indexOf('.'), dot);
    if (STANDARD_CONTAINER_MODULES.has(module)) return module + '.' + leaf;
    return;
  }
  if (!claim.scope) return;
  const imports = containerImports.get(indexes.scopeTree)?.get(claim.scope.filePath);
  return imports?.find(
    (imp) =>
      imp.localName === name &&
      imp.importedName === edge.targetExportedName &&
      allowed.has(imp.importedName) &&
      imp.atRange &&
      rangesOverlap(imp.atRange, claim.claims[0].range),
  )?.importedName;
}

type KeyFact = {
  line: number;
  name: string;
  kind: 'function' | 'plain' | 'enum';
  members?: string[];
};
interface KeyFacts {
  readonly definitions: KeyFact[];
  readonly mutations: string[];
}
const files = new Map<string, KeyFacts>();
const workspaces = new WeakMap<ScopeTree, Map<string, ReadonlyMap<number, KeyFact>>>();

function enumMember(statement: SyntaxNode): string | undefined {
  const assignment = statement.firstNamedChild;
  if (statement.type !== 'expression_statement' || assignment?.type !== 'assignment') return;
  const lhs = assignment.childForFieldName('left'),
    rhs = assignment.childForFieldName('right');
  if (
    lhs?.type === 'identifier' &&
    !lhs.text.startsWith('_') &&
    LITERAL_MEMBER_VALUES.has(rhs?.type)
  )
    return lhs.text;
}
function ordinaryEnum(node: SyntaxNode, enumNames: Set<string>): string[] | undefined {
  const bases = node.childForFieldName('superclasses')?.namedChildren;
  if (bases?.length !== 1 || !enumNames.has(bases[0].text.replaceAll(/\s/gu, ''))) return;
  const body = node.childForFieldName('body')?.namedChildren.filter((n) => !n.isExtra);
  const names = body?.map(enumMember);
  if (names?.length && names.every((n): n is string => n !== undefined)) return names;
}
function declaredKey(node: SyntaxNode, enumNames: Set<string>): KeyFact | undefined {
  const name = node.childForFieldName('name');
  if (!name) return;
  const at = { line: node.startPosition.row + 1, name: name.text };
  if (node.type === 'function_definition') return { ...at, kind: 'function' };
  if (node.type !== 'class_definition') return;
  const body = node.childForFieldName('body')?.namedChildren.filter((n) => !n.isExtra);
  if (
    !node.childForFieldName('superclasses') &&
    body?.length === 1 &&
    body[0].type === 'pass_statement'
  )
    return { ...at, kind: 'plain' };
  const members = ordinaryEnum(node, enumNames);
  if (members) return { ...at, kind: 'enum', members };
}

function forgetEnumName(names: Set<string>, name: string): void {
  names.delete(name);
  names.delete(name + '.Enum');
}

function rememberEnumImports(node: SyntaxNode, names: Set<string>): void {
  const direct =
    node.type === 'import_from_statement' && node.childForFieldName('module_name')?.text === 'enum';
  if (!direct && node.type !== 'import_statement') return;
  for (const entry of node.childrenForFieldName('name')) {
    const name = entry.childForFieldName('name') ?? entry;
    const alias = entry.childForFieldName('alias')?.text ?? name.text;
    if (direct && name.text === 'Enum') names.add(alias);
    if (!direct && name.text === 'enum') names.add(alias + '.Enum');
  }
}

// A later write, alternate definition or wildcard import leaves the runtime binding open.
function updateNames(node: SyntaxNode, enumNames: Set<string>, items: Map<string, KeyFact>): void {
  if (
    node.type === 'import_from_statement' &&
    node.namedChildren.some((n) => n.type === 'wildcard_import')
  ) {
    enumNames.clear();
    items.clear();
    return;
  }
  for (const id of node.descendantsOfType('identifier')) {
    forgetEnumName(enumNames, id.text);
    items.delete(id.text);
  }
  rememberEnumImports(node, enumNames);
}
function mutatedKeyClass(node: SyntaxNode): string | undefined {
  const lhs = node.childForFieldName('left');
  if (
    node.type === 'assignment' &&
    lhs?.type === 'attribute' &&
    lhs.childForFieldName('attribute')?.text === '__index__'
  )
    return lhs.childForFieldName('object')?.text;
  if (node.type !== 'call' || node.childForFieldName('function')?.text !== 'setattr') return;
  const args = node.childForFieldName('arguments')?.namedChildren;
  if (args?.length === 3 && /^(?:'__index__'|"__index__")$/.test(args[1].text)) return args[0].text;
}

function updateKeyDefinition(
  node: SyntaxNode,
  enumNames: Set<string>,
  items: Map<string, KeyFact>,
): void {
  if (node.type === 'class_definition' || node.type === 'function_definition') {
    const name = node.childForFieldName('name')?.text;
    if (!name) return;
    forgetEnumName(enumNames, name);
    const fact = declaredKey(node, enumNames);
    if (fact) items.set(name, fact);
    else items.delete(name);
  } else updateNames(node, enumNames, items);
}

export function capturePythonKeyDefinitions(
  file: string,
  root: SyntaxNode,
  mayMutate: boolean,
): void {
  const enumNames = new Set<string>(),
    items = new Map<string, KeyFact>();
  for (const node of root.namedChildren) {
    updateKeyDefinition(node, enumNames, items);
  }
  const mutations = mayMutate
    ? root
        .descendantsOfType(['assignment', 'call'])
        .map(mutatedKeyClass)
        .filter((n): n is string => !!n)
    : [];
  if (!file.endsWith('.ipynb') && (items.size || mutations.length))
    files.set(file, { definitions: [...items.values()], mutations });
  else files.delete(file);
}
export function pythonKeyDefinitions(file: string): KeyFacts | undefined {
  return files.get(file);
}
function snapshot(file: ParsedFile): KeyFacts | undefined {
  return (file.captureSideChannel as { indexKeys?: KeyFacts } | undefined)?.indexKeys;
}
function mutatedClasses(parsed: readonly ParsedFile[]): Set<string> {
  const result = new Set<string>();
  for (const file of parsed) {
    const names = snapshot(file)?.mutations ?? [];
    for (const name of names) {
      result.add(name.split('.').at(-1));
      for (const binding of file.parsedImports) {
        if (binding.kind === 'named' && binding.localName === name)
          result.add(binding.importedName);
      }
    }
  }
  return result;
}
export function registerPythonKeyDefinitions(parsed: readonly ParsedFile[], tree: ScopeTree): void {
  const result = new Map<string, ReadonlyMap<number, KeyFact>>();
  const imports = new Map<string, readonly ContainerImport[]>();
  const mutable = mutatedClasses(parsed);
  const modules = new Set(parsed.map((f) => f.filePath));
  for (const file of parsed) {
    const standard = file.parsedImports.filter(isContainerImport);
    if (standard.length) imports.set(file.filePath, standard);
    const keys = snapshot(file)?.definitions;
    if (!keys?.length) continue;
    const folder = file.filePath.slice(0, file.filePath.lastIndexOf('/') + 1);
    const shadowEnum = ['enum.py', 'enum/__init__.py'].some(
      (name) => modules.has(name) || modules.has(folder + name),
    );
    const safe = keys.filter(
      (k) => k.kind === 'function' || (!mutable.has(k.name) && (k.kind !== 'enum' || !shadowEnum)),
    );
    result.set(file.filePath, new Map(safe.map((k) => [k.line, k])));
  }
  workspaces.set(tree, result);
  containerImports.set(tree, imports);
}
function factOf(def: SymbolDefinition | undefined, ctx: Context): KeyFact | undefined {
  const line = def?.declarationRange?.startLine;
  if (!def || !line) return;
  const key = workspaces.get(ctx.indexes.scopeTree)?.get(def.filePath)?.get(line);
  if (key?.name === def.qualifiedName?.split('.').at(-1)) return key;
}
function nameClaim(name: string, site: Use, ctx: Context) {
  return lookupNameClaim(site.inScope, name, ctx.indexes, {
    purpose: 'value',
    position: site.atRange,
  });
}
function declaredFact(claim: ReturnType<typeof nameClaim>, ctx: Context): KeyFact | undefined {
  const def = claim.bindings[0]?.def;
  if (def && claim.bindings.every((r) => r.def.nodeId === def.nodeId)) return factOf(def, ctx);
}
function namesNonIndexable(value: string, ctx: Context): boolean {
  const [, kind, name, member] = value.split('.');
  const claim = nameClaim(name, ctx.useSite, ctx);
  const fact = declaredFact(claim, ctx);
  if (kind === 'member') return fact?.kind === 'enum' && fact.members?.includes(member) === true;
  if (fact?.kind === 'function') return true;
  const binding = claim.typeBinding;
  if (binding?.source !== 'constructor-inferred' || !binding.declaredAtScope) return false;
  const constructor = nameClaim(
    binding.rawName,
    { inScope: binding.declaredAtScope, atRange: binding.lookupPosition },
    ctx,
  );
  return declaredFact(constructor, ctx)?.kind === 'plain';
}
export const sequenceSliceOperand = '<sequence-slice>';

/** A concrete list or tuple slice keeps its container type for the next index. */
export function pythonIndexedElement(
  container: string,
  via: ElementAccessRoute,
): string | undefined {
  // Without a declaration, only known containers have a positional element type.
  const name = pythonIndexedTypeName(container);
  if (name) {
    const origin = pythonStandardContainer(
      name,
      via.kind === 'index' ? via.declarationContext : undefined,
    );
    if (!origin) return;
    if (origin !== name && !name.includes('.')) container = origin + container.slice(name.length);
  }
  if (via.kind === 'index' && via.operand?.value === sequenceSliceOperand) {
    if (via.selectedMember) via.markMemberlessElement?.();
    return container;
  }
  return indexOnlyElementType(container, via);
}

export function pythonNamedIndexValidation(
  container: string,
  via: ElementAccessRoute,
): string | undefined {
  if (
    via.kind === 'index' &&
    via.declarationContext &&
    via.operand?.value.startsWith('<sequence>.') &&
    namesNonIndexable(via.operand.value, via.declarationContext)
  )
    return via.rejectOperand?.();
  return pythonIndexedElement(container, via);
}
export function namedPythonSequenceKey(key: SyntaxNode): IndexOperand | undefined {
  if (key.type === 'identifier') return { kind: 'literal', value: `<sequence>.value.${key.text}` };
  const owner = key.childForFieldName('object'),
    name = key.childForFieldName('attribute');
  if (key.type === 'attribute' && owner?.type === 'identifier' && name)
    return { kind: 'literal', value: `<sequence>.member.${owner.text}.${name.text}` };
}
