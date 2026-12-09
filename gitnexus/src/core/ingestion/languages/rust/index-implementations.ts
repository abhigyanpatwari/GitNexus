import type { ParsedFile, ScopeTree, SymbolDefinition } from 'gitnexus-shared';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';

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
  readonly unit: boolean;
  readonly variants: readonly string[];
}
interface Implementation {
  readonly owner: string;
  readonly trait: string;
  readonly key?: Key;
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
  readonly importsIndex: boolean;
}
interface Workspace {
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
  if (args[0].type === 'primitive_type') return { name };
  if (args[0].type !== 'type_identifier') return;
  const formals = item.childForFieldName('type_parameters')?.namedChildren;
  if (!formals?.some((p) => p.childForFieldName('name')?.text === name)) return { name };
  const parameter =
    owner
      .childForFieldName('type_arguments')
      ?.namedChildren.findIndex((p) => p.type === 'type_identifier' && p.text === name) ?? -1;
  if (parameter >= 0) return { name, parameter };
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
  return { owner: name, trait: head, key: index ? implKey(item, owner, trait) : undefined };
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
    return (
      !args ||
      !args
        .slice(1, -1)
        .split(',')
        .every((arg) => !arg.trim() || builtins.has(arg.trim()))
    );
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

function indexMethodOwners(root: SyntaxNode): [string, string][] {
  const out: [string, string][] = [];
  for (const item of root.descendantsOfType(['impl_item', 'trait_item'])) {
    const owner = item.childForFieldName('type');
    const trait =
      item.type === 'trait_item' ? item.childForFieldName('name') : item.childForFieldName('trait');
    const name = baseTypeName(owner, trait);
    for (const child of item.childForFieldName('body')?.namedChildren ?? []) {
      if (child.type !== 'function_item' && child.type !== 'function_signature_item') continue;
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

export function rustIndexDeclarations(root: SyntaxNode): RustIndexDeclarations | undefined {
  const types: Nominal[] = [],
    impls: Implementation[] = [];
  for (const item of root.namedChildren) {
    const type = nominalType(item);
    if (type) types.push(type);
  }
  const names = new Set(types.map((t) => t.name));
  let opaque = root.namedChildren.some(opaqueRustItem);
  for (const item of root.descendantsOfType('impl_item')) {
    const fact = implementation(item);
    if (fact) impls.push({ ...fact, concreteOwner: isConcreteOwner(item, fact, names) });
    else if (item.childForFieldName('trait')) opaque = true;
  }
  const functionParams = unboundedRustParameters(root);
  const methods = indexMethodOwners(root);
  if (types.length || impls.length || opaque || functionParams.length || methods.length)
    return { types, impls, opaque, functionParams, methods };
}

function addFile(parsed: ParsedFile, data: Workspace): void {
  const facts = (
    parsed.captureSideChannel as { indexDeclarations?: RustIndexDeclarations } | undefined
  )?.indexDeclarations;
  const importsIndex = parsed.parsedImports.some(
    (i) => i.kind === 'named' && i.localName === 'Index' && standardIndex.test(i.targetRaw),
  );
  data.files.set(parsed.filePath, {
    importsIndex,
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
    const group = data.impls.get(impl.owner) ?? [];
    data.nominalTraits.set(
      impl.trait,
      impl.concreteOwner === true && data.nominalTraits.get(impl.trait) !== false,
    );
    group.push(impl);
    data.impls.set(impl.owner, group);
  }
}

export function registerRustIndexDeclarations(files: readonly ParsedFile[], tree: ScopeTree): void {
  const data: Workspace = {
    files: new Map(),
    impls: new Map(),
    methods: new Map(),
    nominalTraits: new Map(),
    opaque: false,
  };
  for (const file of files) addFile(file, data);
  registered.set(tree, data);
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
  return nominalDefinition(first, via);
}

function nominalDefinition(def: SymbolDefinition, via: Route): Nominal | undefined {
  const ctx = via.declarationContext;
  if (!ctx || (def.type !== 'Struct' && def.type !== 'Enum')) return;
  const data = registered.get(ctx.indexes.scopeTree);
  const name = def.qualifiedName?.split('.').at(-1);
  const fact = name && data?.files.get(def.filePath)?.nominal.get(name);
  if (fact && fact.line === def.declarationRange?.startLine) return fact;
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
  const fact = nominalDefinition(first, via);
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
  if (!file || !registered.get(ctx.indexes.scopeTree)?.files.get(file)?.importsIndex) return false;
  return !via.hasDeclaration?.(
    'Index',
    (c) => c.typeBinding !== undefined || c.bindings.length > 0,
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

function soleIndexKey(written: string, via: Route): string | undefined {
  const ctx = via.declarationContext,
    name = /^(\w+)\s*(?:<|$)/.exec(written)?.[1];
  if (!name || !ctx) return;
  const data = registered.get(ctx.indexes.scopeTree);
  if (data?.opaque !== false || !data.impls.has(name)) return;
  if (!visibleNominal(name, via) || !importedRustIndex(via)) return;
  const implementations = data.impls.get(name) ?? [];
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
