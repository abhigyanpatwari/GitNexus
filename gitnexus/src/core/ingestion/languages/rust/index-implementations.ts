import type { ParsedFile, Scope, ScopeId, ScopeTree, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { canonicalRustIdent } from './visibility.js';

const BUILTIN_ATTRIBUTES = new Set([
  'allow',
  'warn',
  'deny',
  'forbid',
  'repr',
  'inline',
  'test',
  'must_use',
  'deprecated',
  'doc',
]);
const CONCRETE_INDEX_KEYS = new Set(['usize', 'bool']);

type Route = Extract<ElementAccessRoute, { kind: 'index' }>;
type Key = { readonly name: string; readonly parameter?: number };
interface Nominal {
  readonly name: string;
  readonly line: number;
  readonly column: number;
  readonly unit: boolean;
  readonly variants: readonly string[];
}
interface Implementation {
  readonly owner: string;
  readonly ownerPath?: string;
  /** Absent at file scope, null when macros can change the module's bindings. */
  readonly module?: string | null;
  readonly trait: string;
  readonly key?: Key;
  /** Bare associated type, or the position of a parameter of the implemented type. */
  readonly output?: {
    readonly type: string | number;
    readonly arity: number;
    readonly root?: string;
  };
  readonly concreteOwner?: boolean;
}
export interface RustIndexDeclarations {
  readonly functionParams?: readonly (readonly [string, string[]])[];
  readonly methods?: readonly (readonly [string, string])[];
  readonly types: Nominal[];
  readonly impls: Implementation[];
  readonly opaque: boolean;
}
interface FileFacts {
  readonly nominal: Map<string, Nominal>;
  readonly params: ReadonlyMap<string, readonly string[]>;
  readonly indexImports?: ReadonlySet<ScopeId>;
}
interface BoundIndex extends Implementation {
  readonly scope: Scope;
}
interface Workspace {
  readonly resolvePath: (path: string, from: Scope) => SymbolDefinition | undefined;
  readonly indexByOwner: Map<string, BoundIndex[]>;
  readonly files: Map<string, FileFacts>;
  readonly methods: Map<string, Set<string>>;
  readonly nominalTraits: Map<string, boolean>;
  readonly impls: Map<string, Implementation[]>;
  opaque: boolean;
}
const registered = new WeakMap<ScopeTree, Workspace>();
const standardIndex = /^(?:::)?(?:std|core)::ops::Index$/;
const primitive = /^(?:[iu](?:8|16|32|64|128|size)|f32|f64|bool|char)$/;
const integer = /^[iu](?:8|16|32|64|128|size)$/;

function nominalType(item: SyntaxNode): Nominal | undefined {
  const name = item.childForFieldName('name')?.text;
  if (!name || (item.type !== 'enum_item' && item.type !== 'struct_item')) return;
  const body = item.childForFieldName('body');
  const variants =
    item.type === 'enum_item'
      ? body?.namedChildren.flatMap((v) => {
          const value = v.childForFieldName('name');
          return value && !v.childForFieldName('body') ? [value.text] : [];
        })
      : undefined;
  return {
    name,
    line: item.startPosition.row + 1,
    column: item.startPosition.column,
    unit: item.type === 'struct_item' && !body,
    variants: variants ?? [],
  };
}

function baseType(node: SyntaxNode): string | undefined {
  const base = node.type === 'generic_type' ? node.childForFieldName('type') : node;
  const name = base?.childForFieldName('name') ?? base;
  if (name?.type === 'type_identifier') return name.text;
}

function implKey(item: SyntaxNode, owner: SyntaxNode, trait: SyntaxNode): Key | undefined {
  if (
    item
      .childForFieldName('type_parameters')
      ?.namedChildren.some((p) => p.type !== 'type_parameter' || p.childForFieldName('bounds')) ||
    item.namedChildren.some((n) => n.type === 'where_clause')
  )
    return;
  const args = trait.childForFieldName('type_arguments')?.namedChildren.filter((n) => !n.isExtra);
  if (args?.length !== 1) return;
  const name = args[0].text;
  if (args[0].type === 'primitive_type' || name === '&str') return { name };
  if (args[0].type !== 'type_identifier') return;
  const formals = item.childForFieldName('type_parameters')?.namedChildren;
  if (!formals?.some((p) => p.childForFieldName('name')?.text === name)) return { name };
  const parameter =
    owner
      .childForFieldName('type_arguments')
      ?.namedChildren.findIndex((p) => p.type === 'type_identifier' && p.text === name) ?? -1;
  if (parameter >= 0) return { name, parameter };
}

/** Only an unconditional impl for the entire nominal type can be substituted
 * directly. Order parameters by the owner, not by the impl's parameter list. */
function indexOutput(item: SyntaxNode, owner: SyntaxNode, path: string) {
  if (item.parent?.type !== 'source_file' && item.parent?.parent?.type !== 'mod_item') return;
  const base = owner.type === 'generic_type' ? owner.childForFieldName('type') : owner;
  if (base?.type !== 'type_identifier' && base?.type !== 'scoped_type_identifier') return;
  // A bare nominal owner is an application with zero substitution slots.
  const args =
    owner.childForFieldName('type_arguments')?.namedChildren.filter((n) => !n.isExtra) ?? [];
  const params = item.childForFieldName('type_parameters')?.namedChildren ?? [];
  if (args.length !== params.length) return;
  const remaining = new Set(params.map((p) => p.childForFieldName('name')?.text));
  if (args.some((arg) => !remaining.delete(arg.text))) return;
  const output = item
    .childForFieldName('body')
    ?.namedChildren.find(
      (n) => n.type === 'type_item' && n.childForFieldName('name')?.text === 'Output',
    )
    ?.childForFieldName('type');
  if (output?.type !== 'type_identifier' && output?.type !== 'scoped_type_identifier') return;
  const slot = args.findIndex((arg) => arg.text === output.text);
  const root = path === 'Index' ? undefined : path.split('::').find(Boolean);
  return { type: slot < 0 ? output.text : slot, arity: args.length, root };
}

function implementation(item: SyntaxNode): Implementation | undefined {
  const owner = item.childForFieldName('type'),
    trait = item.childForFieldName('trait');
  if (!owner || !trait) return;
  const name = baseType(owner),
    head = baseType(trait);
  if (!name || !head) return;
  const path = trait.type === 'generic_type' ? trait.childForFieldName('type')?.text : trait.text;
  const index = head === 'Index' && (path === 'Index' || standardIndex.test(path ?? ''));
  const key = index ? implKey(item, owner, trait) : undefined;
  const base = owner.type === 'generic_type' ? owner.childForFieldName('type') : owner;
  return {
    owner: name,
    ownerPath: index && base?.type === 'scoped_type_identifier' ? base.text : undefined,
    trait: head,
    key,
    output: key && path ? indexOutput(item, owner, path) : undefined,
  };
}

function opaqueRustItem(node: SyntaxNode): boolean {
  if (
    node.type === 'macro_invocation' ||
    (node.type === 'mod_item' && !node.childForFieldName('body'))
  )
    return true;
  if (node.type !== 'attribute_item') return false;
  const attr = node.firstNamedChild,
    name = attr?.firstNamedChild?.text;
  if (name === 'derive') {
    const builtins = new Set([
      'Hash',
      'Eq',
      'PartialEq',
      'Debug',
      'Clone',
      'Copy',
      'Default',
      'Ord',
      'PartialOrd',
    ]);
    const args = attr?.lastNamedChild?.text;
    return !args
      ?.slice(1, -1)
      .split(',')
      .every((arg) => !arg.trim() || builtins.has(arg.trim()));
  }
  return name !== undefined && !BUILTIN_ATTRIBUTES.has(name);
}

function unboundedRustParameters(root: SyntaxNode): [string, string[]][] {
  const result: [string, string[]][] = [];
  for (const node of root.descendantsOfType('function_item')) {
    if (node.namedChildren.some((child) => child.type === 'where_clause')) continue;
    const names = node.childForFieldName('type_parameters')?.namedChildren.flatMap((p) => {
      const name = p.childForFieldName('name');
      return p.type === 'type_parameter' && !p.childForFieldName('bounds') && name
        ? [name.text]
        : [];
    });
    if (names?.length)
      result.push([`${node.startPosition.row + 1}:${node.startPosition.column}`, names]);
  }
  return result;
}

type InherentMethodVisitor = (impl: SyntaxNode, method: SyntaxNode) => void;

function indexMethodOwners(
  root: SyntaxNode,
  visitInherent?: InherentMethodVisitor,
): [string, string][] {
  const out: [string, string][] = [];
  for (const item of root.descendantsOfType(['impl_item', 'trait_item'])) {
    const owner = item.childForFieldName('type');
    const trait =
      item.type === 'trait_item' ? item.childForFieldName('name') : item.childForFieldName('trait');
    const name = baseTypeName(owner, trait);
    const visit = item.type === 'impl_item' && !trait ? visitInherent : undefined;
    for (const child of item.childForFieldName('body')?.namedChildren ?? []) {
      if (child.type !== 'function_item' && child.type !== 'function_signature_item') continue;
      visit?.(item, child);
      const member = child.childForFieldName('name')?.text;
      if (member) out.push([member, name]);
    }
  }
  return out;
}

function baseTypeName(owner: SyntaxNode | undefined, trait: SyntaxNode | undefined): string {
  if (!trait) return (owner && baseType(owner)) ?? '<unknown>';
  if (owner?.text === 'str') return '<override>.str';
  if (owner?.type === 'array_type' && !owner.childForFieldName('length'))
    return '<override>.' + owner.text;
  return '<trait>.' + (baseType(trait) ?? trait.text);
}

function isConcreteOwner(
  item: SyntaxNode,
  fact: Implementation,
  names: ReadonlySet<string>,
): boolean {
  return (
    item.parent?.type === 'source_file' &&
    item.childForFieldName('type')?.type === 'type_identifier' &&
    !item.childForFieldName('type_parameters') &&
    names.has(fact.owner)
  );
}

function modulePrefix(line: number, column: number): string {
  return `${line}:${column}/`;
}

/** Inspect the enclosing module once, even if it implements several index keys. */
function inlineIndexModule(
  item: SyntaxNode,
  modules: Map<number, string | null>,
): string | null | undefined {
  const body = item.parent;
  const module = body?.parent;
  if (!body || module?.type !== 'mod_item') return;
  if (!modules.has(module.id)) {
    const id = body.namedChildren.some(opaqueRustItem)
      ? null
      : modulePrefix(module.startPosition.row + 1, module.startPosition.column);
    modules.set(module.id, id);
  }
  return modules.get(module.id);
}

export function rustIndexDeclarations(
  root: SyntaxNode,
  visitInherent?: InherentMethodVisitor,
): RustIndexDeclarations | undefined {
  const types: Nominal[] = [],
    impls: Implementation[] = [];
  for (const item of root.namedChildren) {
    const type = nominalType(item);
    if (type) types.push(type);
  }
  const names = new Set(types.map((t) => t.name));
  const modules = new Map<number, string | null>();
  let opaque = root.namedChildren.some(opaqueRustItem);
  for (const item of root.descendantsOfType('impl_item')) {
    const fact = implementation(item);
    if (fact) {
      const module = fact.trait === 'Index' ? inlineIndexModule(item, modules) : undefined;
      impls.push({ ...fact, module, concreteOwner: isConcreteOwner(item, fact, names) });
    } else if (item.childForFieldName('trait')) opaque = true;
  }
  const functionParams = unboundedRustParameters(root);
  const methods = indexMethodOwners(root, visitInherent);
  if (types.length || impls.length || opaque || functionParams.length || methods.length)
    return { types, impls, opaque, functionParams, methods };
}

function addImplementation<T extends Implementation>(
  groups: Map<string, T[]>,
  impl: T,
  key = impl.owner,
) {
  const group = groups.get(key);
  if (group) group.push(impl);
  else groups.set(key, [impl]);
}

function addFile(parsed: ParsedFile, data: Workspace, indexes: ScopeResolutionIndexes): void {
  const facts = (
    parsed.captureSideChannel as { indexDeclarations?: RustIndexDeclarations } | undefined
  )?.indexDeclarations;
  let indexImports: Set<ScopeId> | undefined;
  for (const item of parsed.parsedImports) {
    if (item.kind !== 'named' || item.localName !== 'Index' || !item.declaredAtScope) continue;
    if (standardIndex.test(item.targetRaw)) {
      indexImports ??= new Set();
      indexImports.add(item.declaredAtScope);
    }
  }
  data.files.set(parsed.filePath, {
    indexImports,
    params: new Map(facts?.functionParams),
    nominal: new Map(facts?.types.map((n) => [n.name, n])),
  });
  if (!facts) return;
  data.opaque ||= facts.opaque;
  for (const [member, owner] of facts.methods ?? []) {
    const owners = data.methods.get(member) ?? new Set<string>();
    owners.add(owner);
    data.methods.set(member, owners);
  }
  for (const impl of facts.impls) {
    data.nominalTraits.set(
      impl.trait,
      impl.concreteOwner === true && data.nominalTraits.get(impl.trait) !== false,
    );
    addImplementation(data.impls, impl);
  }
  if (!facts.opaque && facts.impls.some((impl) => impl.trait === 'Index'))
    bindIndexOwners(facts.impls, parsed, data, indexes);
}

/** The receiver belongs to its declaration, while the trait and associated
 * type are spelled in the impl's module. Those modules can differ. */
function bindIndexOwners(
  impls: readonly Implementation[],
  parsed: ParsedFile,
  data: Workspace,
  indexes: ScopeResolutionIndexes,
) {
  const modules = new Map<string, Scope>();
  for (const scope of parsed.scopes) {
    if (scope.kind === 'Module') modules.set('', scope);
    if (scope.kind === 'Namespace')
      modules.set(modulePrefix(scope.range.startLine, scope.range.startCol), scope);
  }
  for (const impl of impls) {
    if (impl.trait !== 'Index' || impl.module === null) continue;
    const scope = modules.get(impl.module ?? '');
    if (!scope) continue;
    const owner = indexType(impl.ownerPath ?? impl.owner, scope.id, indexes, data);
    if (owner) addImplementation(data.indexByOwner, { ...impl, scope }, owner.nodeId);
  }
}

export function registerRustIndexDeclarations(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  resolvePath: Workspace['resolvePath'],
): void {
  const data: Workspace = {
    resolvePath,
    indexByOwner: new Map(),
    files: new Map(),
    impls: new Map(),
    methods: new Map(),
    nominalTraits: new Map(),
    opaque: false,
  };
  for (const file of files) addFile(file, data, indexes);
  registered.set(indexes.scopeTree, data);
}

/** Standard range indexing returns a slice or str. An inherent method defined on the
 * element cannot be its target, even when a trait overrides the same name on the slice. */
export function rangeMemberIsUnrelated(
  member: string,
  element: string | undefined,
  via: Route,
): boolean {
  const ctx = via.declarationContext;
  const data = ctx && registered.get(ctx.indexes.scopeTree);
  const owners = data?.methods.get(member);
  if (owners?.has('<unknown>') !== false) return false;
  const override = element ? '<override>.[' + element + ']' : '<override>.str';
  if (owners.has(override))
    return element ? owners.has(element) : [...owners].some((name) => !name.startsWith('<'));
  for (const name of owners) {
    if (name.startsWith('<override>.')) return false;
    if (name.startsWith('<trait>.') && (data.opaque || !data.nominalTraits.get(name.slice(8))))
      return false;
  }
  return owners.size > 0;
}

function visibleNominal(name: string, via: Route): Nominal | undefined {
  const ctx = via.declarationContext;
  if (!ctx) return;
  const { indexes, useSite } = ctx;
  const claim = lookupNameClaim(useSite.inScope, name, indexes, {
    purpose: 'type',
    position: useSite.atRange,
  });
  const first = claim.bindings[0]?.def;
  if (!first || !claim.bindings.every((r) => r.def.nodeId === first.nodeId)) return;
  return nominalDefinition(first, ctx);
}

function nominalDefinition(def: SymbolDefinition, ctx: IndexContext): Nominal | undefined {
  if (def.type !== 'Struct' && def.type !== 'Enum') return;
  const data = registered.get(ctx.indexes.scopeTree);
  const name = def.qualifiedName?.split('.').at(-1);
  const fact = name && data?.files.get(def.filePath)?.nominal.get(name);
  const range = def.declarationRange;
  if (fact && fact.line === range?.startLine && fact.column === range.startCol) return fact;
}

export function unitRustKey(name: string, via: Route): string | undefined {
  const ctx = via.declarationContext;
  if (!ctx) return;
  const { indexes, useSite } = ctx;
  const claim = lookupNameClaim(useSite.inScope, name, indexes, {
    purpose: 'value',
    position: useSite.atRange,
  });
  const first = claim.bindings[0]?.def;
  if (!first || claim.typeBinding || !claim.bindings.every((r) => r.def.nodeId === first.nodeId))
    return;
  const fact = nominalDefinition(first, ctx);
  if (fact?.unit) return '<unit>.' + fact.name;
}

export function rustVariantKey(node: SyntaxNode): string | undefined {
  if (node.type !== 'scoped_identifier') return;
  const path = node.childForFieldName('path'),
    name = node.childForFieldName('name');
  if (path?.type === 'identifier' && name?.type === 'identifier')
    return '<variant>.' + path.text + '.' + name.text;
}

export function closedRustKey(value: string, via: Route, container: string): boolean {
  const ctx = via.declarationContext;
  const data = ctx && registered.get(ctx.indexes.scopeTree);
  if (data?.opaque !== false || data.impls.get(container)?.some((i) => i.trait === 'Index'))
    return false;
  const [kind, name, variant] = value.split('.');
  if (kind === '<unit>') return visibleNominal(name, via)?.unit === true;
  return kind === '<variant>' && visibleNominal(name, via)?.variants.includes(variant) === true;
}

function importedRustIndex(via: Route): boolean {
  const ctx = via.declarationContext;
  if (!ctx) return false;
  const file = ctx.indexes.scopeTree.getScope(ctx.scope)?.filePath;
  const imports = file && registered.get(ctx.indexes.scopeTree)?.files.get(file)?.indexImports;
  if (!imports) return false;
  const claim = lookupNameClaim(ctx.scope, 'Index', ctx.indexes, {
    purpose: 'type',
    position: ctx.position,
  });
  return (
    !!claim.scope &&
    imports.has(claim.scope.id) &&
    !claim.typeBinding &&
    !claim.bindings.length &&
    claim.imports.length === 1
  );
}

export function dynIndexShape(
  written: string,
  via: Route,
): { key: string; output: string } | undefined {
  const [, base] = /^dyn\s+((?:(?:::)?(?:std|core)::ops::)?Index)\s*</.exec(written) ?? [];
  if (!base || (base === 'Index' && !importedRustIndex(via))) return;
  const root = base.split('::').find(Boolean);
  if (base !== 'Index' && root && via.hasDeclaration?.(root)) return;
  const parts = typeApplicationArguments(written);
  if (parts?.length !== 2 || !primitive.test(parts[0])) return;
  const output = /^Output\s*=\s*(\w+)$/.exec(parts[1])?.[1];
  if (output) return { key: parts[0], output };
}

export function rustKeyTypeParameter(name: string, via: Route): boolean {
  const ctx = via.declarationContext;
  if (!ctx) return false;
  for (
    let at = ctx.indexes.scopeTree.getScope(ctx.useSite.inScope);
    at;
    at = ctx.indexes.scopeTree.getParent(at.id)
  ) {
    if (at.kind !== 'Function') continue;
    const data = registered.get(ctx.indexes.scopeTree)?.files.get(at.filePath);
    const formals = data?.params.get(`${at.range.startLine}:${at.range.startCol}`);
    if (formals) return formals.includes(name);
    const named = at.ownedDefs.some(
      (def) =>
        (def.type === 'Function' || def.type === 'Method') &&
        def.declarationRange?.startLine === at.range.startLine &&
        def.declarationRange.startCol === at.range.startCol,
    );
    if (named) return false; // A nested function item cannot capture an enclosing type parameter.
  }
  return false;
}

type IndexContext = NonNullable<Route['declarationContext']>;

/** Never treat the tail of a written module path as a lexical name. A
 * qualified path we cannot follow has no proven generic projection. */
function indexType(
  name: string,
  scope: ScopeId,
  indexes: ScopeResolutionIndexes,
  data: Workspace,
  position?: IndexContext['position'],
): SymbolDefinition | null | undefined {
  if (name.includes('::')) {
    if (name.startsWith('::')) return null;
    let at = indexes.scopeTree.getScope(scope);
    while (at && at.kind !== 'Namespace' && at.kind !== 'Module')
      at = indexes.scopeTree.getParent(at.id);
    return at ? (data.resolvePath(name, at) ?? null) : null;
  }
  const claim = lookupNameClaim(scope, name, indexes, { purpose: 'type', position });
  const first = claim.bindings[0]?.def;
  if (!first) return;
  // A bare type in an impl must be declared or imported in that module.
  if (indexes.scopeTree.getScope(scope)?.kind === 'Namespace' && claim.scope?.id !== scope)
    return null;
  if (claim.bindings.some(({ def }) => def.nodeId !== first.nodeId)) return null;
  return first.type === 'Struct' || first.type === 'Enum' ? first : null;
}

/** The trait is named at the impl, which need not be in the caller's file. */
function standardTraitAtImpl(
  root: string | undefined,
  scope: ScopeId,
  file: FileFacts,
  ctx: IndexContext,
) {
  const claim = lookupNameClaim(scope, root ?? 'Index', ctx.indexes, { purpose: 'type' });
  if (claim.typeBinding || claim.bindings.length) return false;
  return root
    ? claim.status === 'absent'
    : file.indexImports?.has(scope) === true && claim.imports.length === 1;
}

function uniqueRustOutput(
  type: string,
  scope: ScopeId,
  ctx: IndexContext,
  data: Workspace,
): string | null {
  const output = indexType(type, scope, ctx.indexes, data);
  const name = output?.qualifiedName?.split('.').at(-1);
  if (!output || !name) return null;
  const visible = lookupNameClaim(ctx.scope, name, ctx.indexes, {
    purpose: 'type',
    position: ctx.position,
  });
  if (visible.bindings.length)
    return visible.bindings.every(({ def }) => def.nodeId === output.nodeId) ? name : null;
  // A caller can invoke a method on the output without importing its name.
  // The spelling-only route is safe here only for the same unique definition.
  const defs = ctx.indexes.qualifiedNames.get(name);
  return visible.status === 'absent' && defs.length === 1 && defs[0] === output.nodeId
    ? name
    : null;
}

function matchesRustIndexKey(key: Key | undefined, args: readonly string[], actual: string) {
  // Coherence rules out a second implementation for a concrete key.
  // An unsuffixed literal can still infer a different integer type.
  if (!key) return actual === '<integer>' ? undefined : false;
  const expected = key.parameter === undefined ? key.name : args[key.parameter];
  if (actual.startsWith('<parameter>.'))
    return key.parameter !== undefined && expected === actual.slice('<parameter>.'.length);
  return expected === actual || (actual === '<integer>' && integer.test(expected));
}

function selectRustIndex(
  impls: readonly BoundIndex[],
  args: readonly string[],
  actual: string,
): BoundIndex | undefined {
  let selected: BoundIndex | undefined;
  for (const impl of impls) {
    const { key, output } = impl;
    if (output && output.arity !== args.length) continue;
    const matches = matchesRustIndexKey(key, args, actual);
    if (matches === false) continue;
    if (!matches || !output || selected) return;
    selected = impl;
  }
  return selected;
}

/** undefined leaves an external spelling alone. null means a workspace
 * binding rules out the standard reading but its output is not proven. */
export function declaredRustIndexOutput(
  name: string,
  written: string,
  actual: string | undefined,
  via: Route,
): string | null | undefined {
  const ctx = via.declarationContext;
  if (!ctx) return;
  const data = registered.get(ctx.indexes.scopeTree);
  if (!data) return;
  const owner = indexType(name, ctx.scope, ctx.indexes, data, ctx.position);
  if (owner === undefined) return;
  if (!owner) return null;
  const args = written.includes('<') ? typeApplicationArguments(written) : [];
  const impls = data.indexByOwner.get(owner.nodeId);
  if (!actual || !args || !impls) return null;
  const selected = selectRustIndex(impls, args, actual);
  if (!selected?.output) return null;
  const { output, scope } = selected;
  const file = data.files.get(scope.filePath);
  if (!file || !standardTraitAtImpl(output.root, scope.id, file, ctx)) return null;
  return typeof output.type === 'number'
    ? args[output.type]
    : uniqueRustOutput(output.type, scope.id, ctx, data);
}

export function rustIndexOwnerName(written: string): string | undefined {
  const [base] = written.split('<', 1);
  const path = base.split('::').map((part) => canonicalRustIdent(part.trim()));
  // Preserve a leading :: so an extern crate cannot become a local module.
  if (
    path.every(
      (part, i) =>
        (i === 0 && !part && path.length > 1) || /^[_\p{XID_Start}]\p{XID_Continue}*$/u.test(part),
    )
  )
    return path.join('::');
}

function soleIndexKey(written: string, via: Route): string | undefined {
  const ctx = via.declarationContext;
  const name = rustIndexOwnerName(written);
  if (!name || !ctx) return;
  const data = registered.get(ctx.indexes.scopeTree);
  if (data?.opaque !== false || !data.impls.size || !importedRustIndex(via)) return;
  const owner = visibleNominal(name, via);
  if (!owner) return;
  const implementations = data.impls.get(owner.name) ?? [];
  if (implementations.some((i) => i.trait !== 'Index')) return;
  const candidates = implementations.filter((i) => i.trait === 'Index');
  const key = candidates.length === 1 && candidates[0].key;
  if (!key) return;
  return key.parameter === undefined
    ? key.name
    : typeApplicationArguments(written)?.[key.parameter];
}

export function rejectsDeclaredRustIndex(written: string, actual: string, via: Route): boolean {
  const key = dynIndexShape(written, via)?.key ?? soleIndexKey(written, via);
  if (!key || key === actual) return false;
  if (via.operand?.kind === 'type' && via.operand.value.trim() === key) return false;
  const formal = via.operand?.value;
  if (formal?.startsWith('<parameter>.') && formal.slice(12) === key) return false;
  if (!CONCRETE_INDEX_KEYS.has(key) && !rustKeyTypeParameter(key, via)) return false;
  if (actual === '<integer>') return !integer.test(key);
  if (actual === '<negative>') return !/^i(?:8|16|32|64|128|size)$/.test(key);
  return primitive.test(actual) || actual.startsWith('&') || actual.startsWith('<');
}

export function rejectsLocalRustBorrow(key: string, actual: string, via: Route): boolean {
  const ctx = via.declarationContext,
    data = ctx && registered.get(ctx.indexes.scopeTree);
  if (data?.opaque !== false || !actual.startsWith('&')) return false;
  const name = actual.slice(1);
  if (name !== 'str' && !primitive.test(name) && name !== '<integer>') return false;
  if (key.startsWith('*const ') || key.startsWith('*mut ')) return true;
  if (!visibleNominal(key, via)) return false;
  return !data.impls.get(key)?.length;
}
