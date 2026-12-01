/**
 * Types an identifier argument can take from outside the statement-local
 * walk in `captures.ts` (#4323): pattern and `out` variables of the enclosing
 * member, and fields and properties of the enclosing type.
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';

type Spell = (typeNode: SyntaxNode | null) => string;

/** Nodes that bound the scope of a pattern or `out` variable declared in them.
 *  An `if` condition is not one: its variables are in scope in the enclosing
 *  block (`if (!int.TryParse(s, out var n)) return; Use(n);`). */
const EXPRESSION_VARIABLE_SCOPES: ReadonlySet<string> = new Set([
  'block',
  'switch_section',
  'switch_expression_arm',
  'while_statement',
  'do_statement',
  'for_statement',
  'foreach_statement',
  'catch_clause',
  'using_statement',
  'lambda_expression',
  'anonymous_method_expression',
  'arrow_expression_clause',
  'local_function_statement',
  'method_declaration',
  'constructor_declaration',
  'operator_declaration',
  'conversion_operator_declaration',
  'accessor_declaration',
]);

interface ExpressionVariable {
  /** Offset where the declaration ends; the variable is read after it. */
  readonly end: number;
  readonly scope: SyntaxNode;
  readonly type: SyntaxNode | null;
}

type TreeCache<T> = WeakMap<object, Map<number, T>>;

function cached<T>(cache: TreeCache<T>, node: SyntaxNode, build: () => T): T {
  let byNode = cache.get(node.tree);
  if (byNode === undefined) {
    byNode = new Map();
    cache.set(node.tree, byNode);
  }
  let value = byNode.get(node.id);
  if (value === undefined) {
    value = build();
    byNode.set(node.id, value);
  }
  return value;
}

const expressionVariablesByTree: TreeCache<ReadonlyMap<string, ExpressionVariable[]>> =
  new WeakMap();

/** `T x` in a declaration pattern (`o is T x`, `case T x`) or an `out T x`
 *  argument, indexed once per member. */
function expressionVariables(member: SyntaxNode): ReadonlyMap<string, ExpressionVariable[]> {
  return cached(expressionVariablesByTree, member, () => {
    const byName = new Map<string, ExpressionVariable[]>();
    for (const node of member.descendantsOfType([
      'declaration_pattern',
      'declaration_expression',
    ])) {
      if (node === null) continue;
      const name = node.childForFieldName('name') ?? node.lastNamedChild;
      const scope = enclosingScope(node);
      if (name?.type !== 'identifier' || scope === undefined) continue;
      const entry = { end: node.endIndex, scope, type: node.childForFieldName('type') };
      byName.set(name.text, [...(byName.get(name.text) ?? []), entry]);
    }
    return byName;
  });
}

function enclosingScope(node: SyntaxNode): SyntaxNode | undefined {
  for (let scope = node.parent; scope !== null; scope = scope.parent) {
    if (EXPRESSION_VARIABLE_SCOPES.has(scope.type)) return scope;
  }
  return undefined;
}

/** The type of the one pattern or `out` variable named by `identifier` that
 *  is declared before it in a scope containing it; `undefined` when none is.
 *  C# forbids two such variables with one name in overlapping scopes. */
export function expressionVariableType(
  member: SyntaxNode,
  identifier: SyntaxNode,
  spell: Spell,
): string | undefined {
  const visible = (expressionVariables(member).get(identifier.text) ?? []).filter(
    (v) =>
      v.end <= identifier.startIndex &&
      v.scope.startIndex <= identifier.startIndex &&
      identifier.endIndex <= v.scope.endIndex,
  );
  if (visible.length === 0) return undefined;
  return visible.length === 1 ? spell(visible[0]!.type) : '';
}

/** Declarations whose name field binds a local name inside a member. */
const NAMED_DECLARATIONS: ReadonlySet<string> = new Set([
  'variable_declarator',
  'parameter',
  'declaration_pattern',
  'declaration_expression',
  'catch_declaration',
  'local_function_statement',
]);

const declaredNamesByTree: TreeCache<ReadonlySet<string>> = new WeakMap();

/**
 * Every name a member binds itself, by any form: locals, parameters, pattern,
 * `out`, `foreach`, `catch`, deconstruction, lambda and query variables. A
 * field read by the same name could be shadowed by one of them, so it stays
 * untyped. Over-approximates: a name bound anywhere in the member counts.
 */
function declaredNames(member: SyntaxNode): ReadonlySet<string> {
  return cached(declaredNamesByTree, member, () => {
    const names = new Set<string>();
    const add = (node: SyntaxNode | null | undefined) => {
      if (node?.type === 'identifier') names.add(node.text);
    };
    for (const node of member.descendantsOfType([
      ...NAMED_DECLARATIONS,
      'foreach_statement',
      'lambda_expression',
      'single_variable_designation',
      'parenthesized_variable_designation',
      'tuple_element',
      'from_clause',
      'let_clause',
      'join_clause',
      'join_into_clause',
      'query_continuation',
    ])) {
      if (node === null) continue;
      if (NAMED_DECLARATIONS.has(node.type)) add(node.childForFieldName('name'));
      else if (node.type === 'foreach_statement')
        addIdentifiers(node.childForFieldName('left'), add);
      else if (node.type === 'lambda_expression')
        addIdentifiers(node.childForFieldName('parameters'), add);
      else addIdentifiers(node, add);
    }
    return names;
  });
}

/** The identifiers that `node` binds directly, without entering expressions. */
function addIdentifiers(
  node: SyntaxNode | null,
  add: (node: SyntaxNode | null | undefined) => void,
): void {
  if (node === null) return;
  if (node.type === 'identifier') {
    add(node);
    return;
  }
  for (const child of node.namedChildren) {
    if (child === null) continue;
    if (child.type === 'identifier') add(child);
    else if (child.type.endsWith('designation') || child.type === 'parameter') {
      addIdentifiers(child.childForFieldName('name') ?? child, add);
    }
  }
}

const TYPE_DECLARATIONS: ReadonlySet<string> = new Set([
  'class_declaration',
  'struct_declaration',
  'record_declaration',
  'interface_declaration',
]);

/**
 * The declared type of field or property `name` of the type enclosing
 * `member`, when the member binds no local of that name. A member inherited
 * from a base type is not seen and stays untyped.
 */
export function memberFieldType(
  member: SyntaxNode,
  name: string,
  spell: Spell,
  ignoreLocals = false,
): string {
  if (!ignoreLocals && declaredNames(member).has(name)) return '';
  let owner = member.parent;
  while (owner !== null && !TYPE_DECLARATIONS.has(owner.type)) owner = owner.parent;
  const body = owner?.childForFieldName('body');
  for (const declaration of body?.namedChildren ?? []) {
    const type = fieldTypeIn(declaration, name);
    if (type !== undefined) return spell(type);
  }
  return '';
}

function fieldTypeIn(declaration: SyntaxNode | null, name: string): SyntaxNode | null | undefined {
  if (declaration?.type === 'property_declaration') {
    return declaration.childForFieldName('name')?.text === name
      ? declaration.childForFieldName('type')
      : undefined;
  }
  if (declaration?.type !== 'field_declaration') return undefined;
  const variables = declaration.namedChildren.find((c) => c?.type === 'variable_declaration');
  const declared = variables?.namedChildren.some(
    (c) => c?.type === 'variable_declarator' && c.childForFieldName('name')?.text === name,
  );
  return declared === true ? (variables?.childForFieldName('type') ?? null) : undefined;
}
