import type { ParsedFile, Scope, ScopeId, ScopeTree, SymbolDefinition } from 'gitnexus-shared';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import { canonicalName, isCsharpReservedTypeKeyword } from './identifiers.js';
import type { CsharpParsedImport } from './interpret.js';
import { csharpIndexMemberDeclaration } from './declared-indexers.js';
import { csharpIndexerBase } from './indexer-bases.js';
import { numericIndexOperand } from './numeric-index.js';

type Route = Extract<ElementAccessRoute, { kind: 'index' }>;
type Members = [string, string][];
export interface StaticIndexFacts {
  staticIndexMembers?: Record<string, Members>;
  primitiveIndexValues?: Record<string, string>;
}
const coordinate = (range: { startLine: number; startCol: number }) =>
  `${range.startLine}:${range.startCol}`;
const modifier = (node: SyntaxNode, name: string) =>
  node.namedChildren.some((n) => n.type === 'modifier' && n.text === name);

/** Key the written primitive type and constant value by the declaration name, not its spelling. */
export function recordPrimitiveIndexValue(
  facts: StaticIndexFacts,
  owner: SyntaxNode,
  name: SyntaxNode | undefined,
): void {
  if (!name) return;
  const decl = owner.type === 'property_declaration' ? owner : name.parent?.parent;
  const type = decl?.childForFieldName('type')?.text;
  if (!type || !isCsharpReservedTypeKeyword(type)) return;
  const initializer = name.parent?.namedChildren.find(
    (child) => child.id !== name.id && !child.isExtra,
  );
  const isConstant = owner.children.some((child) => child.text === 'const');
  const value = isConstant
    ? initializer && numericIndexOperand(initializer)?.split(':')[1]
    : 'runtime';
  facts.primitiveIndexValues ??= {};
  facts.primitiveIndexValues[`${name.startPosition.row + 1}:${name.startPosition.column}`] =
    value === undefined ? type : type + ':' + value;
}

function constantMembers(field: SyntaxNode): Members {
  if (!modifier(field, 'const') || !modifier(field, 'public')) return [];
  const decl = field.namedChildren.find((n) => n.type === 'variable_declaration');
  const type = decl?.childForFieldName('type')?.text;
  if (!type || !isCsharpReservedTypeKeyword(type)) return [];
  return decl.namedChildren.flatMap((v) => {
    const name = v.childForFieldName('name');
    if (v.type !== 'variable_declarator' || !name) return [];
    const initializer = v.namedChildren.find((n) => n.id !== name.id && !n.isExtra);
    const value = initializer && numericIndexOperand(initializer)?.split(':')[1];
    return [
      [canonicalName(name.text), value !== undefined ? type + ':' + value : type] as [
        string,
        string,
      ],
    ];
  });
}

function staticMember(member: SyntaxNode): Members {
  if (member.type === 'field_declaration') return constantMembers(member);
  if (
    member.type !== 'method_declaration' ||
    !modifier(member, 'public') ||
    !modifier(member, 'static')
  )
    return [];
  const name = member.childForFieldName('name');
  if (!name) return [];
  const type = member.childForFieldName('returns')?.text;
  const noArgs = member.childForFieldName('parameters')?.namedChildren.every((p) => p.isExtra);
  const callable =
    noArgs &&
    type &&
    isCsharpReservedTypeKeyword(type) &&
    !member.childForFieldName('type_parameters');
  return [[canonicalName(name.text), callable ? '()' + type : '<method>']];
}

export function recordStaticIndexMembers(
  facts: StaticIndexFacts,
  owner: SyntaxNode | undefined,
): void {
  if (!owner || modifier(owner, 'partial')) return;
  const body = owner.childForFieldName('body');
  if (body?.namedChildren.some((m) => m.type.startsWith('preproc_')) ?? true) return;
  const values = body.namedChildren.flatMap(staticMember);
  if (values.length) {
    facts.staticIndexMembers ??= {};
    facts.staticIndexMembers[`${owner.startPosition.row + 1}:${owner.startPosition.column}`] =
      values;
  }
}

interface StaticValues {
  readonly owners: Map<string, Members | null>;
  readonly primitives: Map<string, Record<string, string>>;
  readonly imports: Map<ScopeId, string[]>;
  ambiguousGlobals: boolean;
}
const fileValues = new WeakMap<ScopeTree, StaticValues>();

/** A verbatim marker or Unicode escape on any segment can appear on
 * either side of a using static directive. Preserve source spellings in the graph. */
function staticTypeName(path: string): string {
  return withoutTypeComments(path)
    .trim()
    .replace(/^global\s*::/u, '')
    .split('.')
    .map((part) => canonicalName(part.trim()))
    .join('.');
}

function staticOwnerName(owner: SymbolDefinition): string {
  return staticTypeName([owner.namespacePrefix, owner.qualifiedName].filter(Boolean).join('.'));
}

function addStaticFile(data: StaticValues, file: ParsedFile): void {
  const facts = file.captureSideChannel as StaticIndexFacts | undefined;
  const values = facts?.staticIndexMembers;
  if (facts?.primitiveIndexValues) data.primitives.set(file.filePath, facts.primitiveIndexValues);
  for (const def of file.localDefs) {
    if (def.type !== 'Class' || !def.declarationRange) continue;
    const name = staticOwnerName(def);
    const members = values?.[coordinate(def.declarationRange)];
    if (data.owners.has(name) || !members) data.owners.set(name, null);
    else data.owners.set(name, members);
  }
  for (const entry of file.parsedImports as readonly CsharpParsedImport[]) {
    if (!entry.importsMembers || !entry.declaredAtScope) continue;
    if (entry.global) data.ambiguousGlobals = true;
    const names = data.imports.get(entry.declaredAtScope) ?? [];
    names.push(staticTypeName(entry.targetRaw));
    data.imports.set(entry.declaredAtScope, names);
  }
}

export function indexCsharpStaticValues(files: readonly ParsedFile[], tree: ScopeTree): void {
  const data: StaticValues = {
    owners: new Map(),
    primitives: new Map(),
    imports: new Map(),
    ambiguousGlobals: false,
  };
  for (const file of files) addStaticFile(data, file);
  fileValues.set(tree, data);
}

function ambiguousEnclosingClass(scope: Scope, name: string): boolean {
  if (scope.kind !== 'Class') return false;
  return scope.ownedDefs.some(
    (def) => canonicalName(def.qualifiedName?.split('.').at(-1) ?? '') === name,
  );
}

function importedMember(name: string, via: Route): string | undefined {
  const ctx = via.declarationContext;
  if (!ctx) return;
  const { indexes, useSite } = ctx;
  const claim = lookupNameClaim(useSite.inScope, name, indexes, {
    purpose: 'value',
    position: useSite.atRange,
  });
  if (claim.typeBinding || claim.status === 'blocked') return;
  if (claim.bindings.some((ref) => ref.def.type !== 'Method')) return;
  const tree = indexes.scopeTree,
    data = fileValues.get(tree);
  if (data?.ambiguousGlobals !== false) return;
  const imports: string[] = [];
  for (let at = tree.getScope(useSite.inScope); at; at = tree.getParent(at.id)) {
    if (
      ambiguousEnclosingClass(at, name) ||
      (at.kind === 'Class' && csharpIndexerBase(at, tree) !== '')
    )
      return;
    imports.push(...(data.imports.get(at.id) ?? []));
  }
  if (imports.length !== 1) return;
  const members = data.owners.get(imports[0]);
  const matches = members?.filter(([member]) => member === name);
  if (matches?.length !== 1) return;
  return matches[0][1];
}

/** Only a receiver bound to a single class can name one of its public constants. */
function qualifiedConstantValue(
  receiver: string,
  member: string,
  ctx: NonNullable<Route['declarationContext']>,
): string | undefined {
  const { indexes, useSite } = ctx;
  const claim = lookupNameClaim(useSite.inScope, receiver, indexes, {
    purpose: 'value',
    position: useSite.atRange,
  });
  if (claim.status !== 'resolved' || claim.typeBinding || claim.bindings.length !== 1) return;
  const owner = claim.bindings[0].def;
  if (owner.type !== 'Class') return;
  const name = staticOwnerName(owner);
  const members = fileValues.get(indexes.scopeTree)?.owners.get(name);
  const matches = members?.filter(([key]) => key === member);
  if (matches?.length !== 1) return;
  const value = matches[0][1];
  if (!value.startsWith('()') && value !== '<method>') return value;
}

function primitiveAtDeclaration(
  def: SymbolDefinition,
  table: ReadonlyMap<string, Record<string, string>>,
): string | undefined {
  return def.nameRange && table.get(def.filePath)?.[coordinate(def.nameRange)];
}

function primitiveIndexValue(via: Route, name?: string): string | undefined {
  const ctx = via.declarationContext;
  if (!ctx) return;
  const table = fileValues.get(ctx.indexes.scopeTree)?.primitives;
  if (!table) return;
  const marker = via.operand?.value;
  if (via.operand?.kind === 'literal' && marker?.startsWith('<member>.')) {
    const [receiver, member] = marker.slice('<member>.'.length).split('.');
    if (!member) return;
    const field = csharpIndexMemberDeclaration(receiver, member, ctx);
    if (field) return primitiveAtDeclaration(field.definition, table);
    return qualifiedConstantValue(receiver, member, ctx);
  }
  if (name) {
    const claim = lookupNameClaim(ctx.useSite.inScope, name, ctx.indexes, {
      purpose: 'value',
      position: ctx.useSite.atRange,
    });
    if (claim.bindings.length !== 1) return;
    const { def } = claim.bindings[0];
    return primitiveAtDeclaration(def, table);
  }
  const binding = ctx.operandBinding;
  const scope = binding?.declaredAtScope && ctx.indexes.scopeTree.getScope(binding.declaredAtScope);
  if (binding?.source === 'annotation' && binding.lookupPosition && scope)
    return table.get(scope.filePath)?.[coordinate(binding.lookupPosition)];
}

export function csharpStaticIndexRoute(via: Route): Route {
  const unresolved = via.untypedBinding?.();
  const route = unresolved?.route ?? via;
  const primitive = primitiveIndexValue(route, unresolved?.name);
  if (primitive) return { ...route, operand: { kind: 'literal', value: primitive } };
  const marker = via.operand?.value;
  const call = marker?.startsWith('<call>.');
  const name = call ? marker.slice(7) : unresolved?.name;
  if (!name) return via;
  const member = importedMember(name, route);
  if (!member) return via;
  const method = member.startsWith('()');
  if (call && !method) return via;
  let value = member;
  if (call) value = `${member.slice(2)}:runtime`;
  else if (method) value = '<method>';
  return { ...route, operand: { kind: 'literal', value } };
}
