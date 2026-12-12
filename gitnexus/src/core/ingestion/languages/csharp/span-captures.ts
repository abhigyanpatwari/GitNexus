import type { SyntaxNode } from '../../utils/ast-helpers.js';

const NESTED_FUNCTIONS = new Set([
  'lambda_expression',
  'anonymous_method_expression',
  'local_function_statement',
]);

export interface SpanCaptureFacts {
  capturedSpanSites?: Record<string, true>;
}

function spanParameters(method: SyntaxNode): Set<string> {
  const names = new Set<string>();
  for (const parameter of method.childForFieldName('parameters')?.namedChildren ?? []) {
    const type = parameter.childForFieldName('type')?.text;
    const name = parameter.childForFieldName('name')?.text;
    if (name && type && /^(?:(?:global::)?System\.)?(?:ReadOnly)?Span\s*</u.test(type))
      names.add(name);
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

function declaresLocal(statement: SyntaxNode, name: string): boolean {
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
    const receiver = access.childForFieldName('expression');
    if (receiver?.type !== 'identifier' || !parameters.has(receiver.text)) continue;
    if (capturesParameter(access, method, receiver.text)) {
      facts.capturedSpanSites ??= {};
      facts.capturedSpanSites[`${access.startPosition.row + 1}:${access.startPosition.column}`] =
        true;
    }
  }
}
