import type { SyntaxNode } from '../../utils/ast-helpers.js';

const NESTED_FUNCTIONS = new Set([
  'lambda_expression',
  'anonymous_method_expression',
  'local_function_statement',
]);

export interface SpanCaptureFacts {
  capturedSpanSites?: Record<string, string>;
}

function spanParameters(method: SyntaxNode): Map<string, string> {
  const names = new Map<string, string>();
  for (const parameter of method.childForFieldName('parameters')?.namedChildren ?? []) {
    const type = parameter.childForFieldName('type')?.text.replace(/\s+/gu, '');
    const name = parameter.childForFieldName('name')?.text;
    if (name && type && /^(?:(?:global::)?System\.)?(?:ReadOnly)?Span</u.test(type))
      names.set(name, type);
  }
  return names;
}

function shadowsParameter(node: SyntaxNode, name: string): boolean {
  const parameters = node.childForFieldName('parameters');
  if (parameters?.text === name) return true;
  return (
    parameters?.namedChildren.some((p) => (p.childForFieldName('name') ?? p).text === name) === true
  );
}

function declaresOutVariable(statement: SyntaxNode, name: string): boolean {
  if (statement.type !== 'expression_statement' && statement.type !== 'local_declaration_statement')
    return false;
  for (const declaration of statement.descendantsOfType('declaration_expression')) {
    if (declaration.childForFieldName('name')?.text !== name) continue;
    const argument = declaration.parent;
    if (argument?.type !== 'argument' || !argument.children.some((c) => c.type === 'out')) continue;
    // An out declaration inside a nested lambda belongs to that lambda alone.
    let at = argument.parent;
    while (at && at.id !== statement.id && !NESTED_FUNCTIONS.has(at.type)) at = at.parent;
    if (at?.id === statement.id) return true;
  }
  return false;
}

function declaresLocal(statement: SyntaxNode, name: string): boolean {
  if (declaresOutVariable(statement, name)) return true;
  if (statement.type !== 'local_declaration_statement') return false;
  const variables = statement.namedChildren.find((n) => n.type === 'variable_declaration');
  return (
    variables?.namedChildren.some(
      (n) => n.type === 'variable_declarator' && n.childForFieldName('name')?.text === name,
    ) === true
  );
}

function capturesParameter(access: SyntaxNode, method: SyntaxNode, name: string): boolean {
  let captured = false;
  for (
    let child = access, at = child.parent;
    at && at.id !== method.id;
    child = at, at = at.parent
  ) {
    if (at.type === 'block' && earlierDeclaration(child, name)) return false;
    if (!NESTED_FUNCTIONS.has(at.type)) continue;
    if (shadowsParameter(at, name)) return false;
    captured = true;
  }
  return captured;
}

function earlierDeclaration(child: SyntaxNode, name: string): boolean {
  for (let prior = child.previousNamedSibling; prior; prior = prior.previousNamedSibling)
    if (declaresLocal(prior, name)) return true;
  return false;
}

/** C# disallows capturing an outer ref-like parameter, even with a valid index operand. */
export function recordSpanCaptures(facts: SpanCaptureFacts, method: SyntaxNode | undefined): void {
  if (!method) return;
  const parameters = spanParameters(method);
  if (!parameters.size) return;
  for (const access of method.descendantsOfType('element_access_expression')) {
    let receiver = access.childForFieldName('expression');
    while (receiver?.type === 'parenthesized_expression')
      receiver = receiver.namedChildren.find((child) => !child.isExtra) ?? null;
    if (receiver?.type !== 'identifier') continue;
    const spelling = parameters.get(receiver.text);
    if (!spelling) continue;
    if (capturesParameter(access, method, receiver.text)) {
      facts.capturedSpanSites ??= {};
      facts.capturedSpanSites[`${access.startPosition.row + 1}:${access.startPosition.column}`] =
        spelling;
    }
  }
}
