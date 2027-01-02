import type Parser from 'tree-sitter';
import { outerParenthesizedExpression } from '../../ingestion/utils/ast-helpers.js';
import { decodeStringLiteral } from '../../ingestion/utils/ecmascript-literals.js';

export function staticString(node: Parser.SyntaxNode | undefined): string | null {
  if (node?.type !== 'string' && node?.type !== 'template_string') return null;
  if (node.namedChildren.some((child) => child.type === 'template_substitution')) return null;
  return decodeStringLiteral(node.text);
}

// The workspace and gRPC scanners must agree on which declaration a use sees.
const DECLARATION_RE =
  /declarator$|parameters?$|pattern$|^(?:arrow_function|function_expression|function_declaration|function_signature|assignment_expression|augmented_assignment_expression|class|class_declaration|abstract_class_declaration|enum_declaration|internal_module|for_in_statement|catch_clause|import_specifier)$/;

// Static initialisers and TypeScript namespaces contain even var declarations.
// The name of a class expression is local to the class.
const FUNCTION_SCOPE = new Set([
  'function_declaration',
  'function_expression',
  'generator_function_declaration',
  'generator_function',
  'method_definition',
  'arrow_function',
  'class_static_block',
  'internal_module',
  // Signature parameters never introduce bindings in the surrounding code.
  'function_signature',
  'method_signature',
  'abstract_method_signature',
  'call_signature',
  'construct_signature',
  'function_type',
  'constructor_type',
]);
const BLOCK_SCOPE =
  /^(?:statement_block|for_in_statement|for_statement|catch_clause|switch_body|class)$/;

export function bindingOwner(node: Parser.SyntaxNode): Parser.SyntaxNode {
  let scope = outerParenthesizedExpression(node).parent ?? node;
  while (scope.type.endsWith('_pattern') && scope.parent) scope = scope.parent;
  return scope;
}

export function isAssignment(owner: Parser.SyntaxNode): boolean {
  return (
    owner.type === 'assignment_expression' ||
    owner.type === 'augmented_assignment_expression' ||
    (owner.type === 'for_in_statement' && !owner.childForFieldName('kind'))
  );
}

export function bindingScope(owner: Parser.SyntaxNode): Parser.SyntaxNode {
  let scope = owner;
  const hoisted =
    (scope.type === 'variable_declarator' && scope.parent?.type === 'variable_declaration') ||
    (scope.type === 'for_in_statement' && scope.childForFieldName('kind')?.type === 'var');
  if (
    [
      'function_declaration',
      'generator_function_declaration',
      'function_signature',
      'internal_module',
    ].includes(scope.type)
  ) {
    scope = scope.parent ?? scope;
  }
  while (
    scope.parent &&
    !FUNCTION_SCOPE.has(scope.type) &&
    (hoisted || !BLOCK_SCOPE.test(scope.type))
  ) {
    scope = scope.parent;
  }
  // Parameters are initialized before the function body's var environment exists.
  if (hoisted) return scope.childForFieldName('body') ?? scope;
  return scope;
}

export function hasTypeModifier(node: Parser.SyntaxNode | null): boolean {
  return node?.children.some((child) => child.type === 'type') ?? false;
}

export function isTypeOnlyBinding(node: Parser.SyntaxNode): boolean {
  return (
    (node.parent?.type === 'import_specifier' && hasTypeModifier(node.parent)) ||
    hasTypeModifier(node.closest(['import_statement']))
  );
}

export function bindsName(node: Parser.SyntaxNode): boolean {
  node = outerParenthesizedExpression(node);
  const parent = node.parent;
  if (
    parent &&
    ['import_clause', 'import_require_clause', 'namespace_import'].includes(parent.type)
  )
    return !isTypeOnlyBinding(node);
  if (parent?.type === 'generator_function' || parent?.type === 'generator_function_declaration')
    return parent.childForFieldName('name')?.id === node.id;
  if (!parent || parent.type === 'type_parameter' || !DECLARATION_RE.test(parent.type))
    return false;
  if (parent.type === 'import_specifier') {
    const local = parent.childForFieldName('alias') ?? parent.childForFieldName('name');
    return local?.id === node.id && !isTypeOnlyBinding(node);
  }
  if (parent.type === 'pair_pattern') return parent.childForFieldName('value')?.id === node.id;
  return !['value', 'right', 'body'].some(
    (field) => parent.childForFieldName(field)?.id === node.id,
  );
}

export function nearestBinding(node: Parser.SyntaxNode, scopes: Pick<ReadonlySet<number>, 'has'>) {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (scopes.has(scope.id)) return scope.id;
  }
  return undefined;
}
