import type { ScopeId } from 'gitnexus-shared';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalName } from './identifiers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';

type Route = Extract<ElementAccessRoute, { kind: 'index' }>;
export interface KotlinIndexDeclarations {
  readonly operators: Record<string, string>;
  readonly parameters: Record<string, readonly string[]>;
  readonly enums: Record<string, true>;
  readonly returnedKeys: Record<string, string>;
}
const declarations = new Map<string, KotlinIndexDeclarations>();
const named = (node: SyntaxNode, kind: string) =>
  node.namedChildren.find((child) => child.type === kind);

function keyParameter(node: SyntaxNode): string | undefined {
  if (node.childForFieldName('receiver')) return;
  const modifiers = named(node, 'modifiers');
  if (!/(?:^|\s)operator(?:\s|$)/u.test(modifiers?.text ?? '')) return;
  if (named(node, 'type_parameters')) return;
  const params = named(node, 'function_value_parameters')?.namedChildren.filter((n) => !n.isExtra);
  if (
    params?.length !== 1 ||
    params[0].type !== 'parameter' ||
    named(params[0], 'parameter_modifiers')
  )
    return;
  const type = named(params[0], 'user_type') ?? named(params[0], 'nullable_type');
  if (type && /^(?:kotlin\.)?[A-Za-z_]\w*\??$/.test(type.text)) return type.text;
}

function soleOperator(decl: SyntaxNode): string | undefined {
  if (decl.namedChildren.some((n) => n.type === 'delegation_specifier')) return;
  const body = named(decl, 'class_body');
  const gets = body?.namedChildren.filter(
    (m) => m.type === 'function_declaration' && named(m, 'simple_identifier')?.text === 'get',
  );
  if (gets?.length === 1) return keyParameter(gets[0]);
}

function indexParameters(decl: SyntaxNode): string[] {
  const params = named(decl, 'type_parameters');
  if (!params || named(decl, 'type_constraints')) return [];
  return params.namedChildren.flatMap((p) => {
    const name = named(p, 'type_identifier');
    return name && !p.children.some((c) => c.type === ':') ? [canonicalName(name.text)] : [];
  });
}

export function recordKotlinIndexDeclaration(
  facts: KotlinIndexDeclarations,
  decl: SyntaxNode,
): void {
  if (decl.type !== 'class_declaration' && decl.type !== 'function_declaration') return;
  const site = `${decl.startPosition.row + 1}:${decl.startPosition.column}`;
  const parameters = indexParameters(decl);
  if (parameters.length) facts.parameters[site] = parameters;
  if (decl.type !== 'class_declaration') return;
  if (named(decl, 'enum_class_body')) facts.enums[site] = true;
  const key = soleOperator(decl);
  if (key) facts.operators[site] = key;
}

export function setKotlinIndexDeclarations(file: string, facts?: KotlinIndexDeclarations): void {
  if (facts && Object.values(facts).some((records) => Object.keys(records).length))
    declarations.set(file, facts);
  else declarations.delete(file);
}
export function clearKotlinIndexDeclarations(): void {
  declarations.clear();
}
export function kotlinIndexDeclarations(file: string): KotlinIndexDeclarations | undefined {
  return declarations.get(file);
}

export function unboundedKotlinParameter(name: string, scope: ScopeId, via: Route): boolean {
  const tree = via.declarationContext?.indexes.scopeTree;
  for (let at = tree?.getScope(scope); at; at = tree.getParent(at.id)) {
    const pos = `${at.range.startLine}:${at.range.startCol}`;
    if (declarations.get(at.filePath)?.parameters[pos]?.includes(name)) return true;
    if (at.typeParameters?.some((p) => p.name === name)) return false;
  }
  return false;
}

export function kotlinIndexClass(name: string, via: Route) {
  const ctx = via.declarationContext;
  if (!ctx) return;
  const claim = lookupNameClaim(ctx.scope, name, ctx.indexes, {
    purpose: 'type',
    position: ctx.position,
  });
  const first = claim.bindings[0]?.def;
  if (
    first &&
    claim.bindings.every((b) => b.def.nodeId === first.nodeId) &&
    (first.type === 'Class' || first.type === 'Enum')
  )
    return first;
}

export function kotlinIndexEnum(def: ReturnType<typeof kotlinIndexClass>): boolean {
  const pos = def?.declarationRange;
  return (
    def?.type === 'Enum' ||
    (!!pos && declarations.get(def.filePath)?.enums?.[`${pos.startLine}:${pos.startCol}`] === true)
  );
}

export function returnedKotlinParameter(name: string, via: Route): boolean {
  const ctx = via.declarationContext,
    site = ctx?.useSite;
  const file = site && ctx.indexes.scopeTree.getScope(site.inScope)?.filePath;
  const pos = site?.atRange;
  if (
    !file ||
    !pos ||
    declarations.get(file)?.returnedKeys?.[`${pos.startLine}:${pos.startCol}`] !== name
  )
    return false;
  return unboundedKotlinParameter(name, site.inScope, via);
}

export function declaredKotlinIndexKey(container: string, via: Route): string | undefined {
  const name = /^(\w+)\s*(?:<|$)/.exec(container)?.[1];
  if (!name) return;
  const owner = kotlinIndexClass(name, via),
    pos = owner?.declarationRange;
  if (!owner || !pos) return;
  const key = declarations.get(owner.filePath)?.operators[`${pos.startLine}:${pos.startCol}`];
  if (!key) return;
  const index = owner.typeParameters?.findIndex((p) => p.name === key) ?? -1;
  return index < 0 ? key : typeApplicationArguments(container)?.[index];
}
