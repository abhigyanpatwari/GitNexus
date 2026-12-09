import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalTypeScriptName } from './identifiers.js';

interface ValueFact {
  readonly value?: string;
  readonly result?: string;
  readonly instance?: string;
}
export interface TsIndexValueFacts {
  declarations?: Map<string, ValueFact | undefined>;
}

function constantValue(node: SyntaxNode | null): string | undefined {
  switch (node?.type) {
    case 'true':
    case 'false':
      return 'boolean';
    case 'number':
      return 'number';
    case 'object':
    case 'array':
    case 'arrow_function':
    case 'function_expression':
      return 'object';
    case 'call_expression': {
      const fn = node.childForFieldName('function');
      if (fn?.type === 'identifier' && fn.text === 'Symbol') return '<global>.symbol';
    }
  }
}

function functionResult(decl: SyntaxNode): string | undefined {
  const annotation = decl.childForFieldName('return_type')?.lastNamedChild?.text;
  if (annotation)
    return ['boolean', 'number', 'symbol', 'bigint', 'object'].includes(annotation)
      ? annotation
      : undefined;
  if (decl.children.some((node) => node.type === 'async')) return;
  const statements = decl.childForFieldName('body')?.namedChildren.filter((node) => !node.isExtra);
  if (statements?.length === 1 && statements[0].type === 'return_statement')
    return constantValue(statements[0].firstNamedChild);
}

function addDeclaration(
  out: Map<string, ValueFact | undefined>,
  id: SyntaxNode | null,
  fact?: ValueFact,
): void {
  if (!id || !['identifier', 'type_identifier'].includes(id.type)) return;
  const name = canonicalTypeScriptName(id.text);
  out.set(name, out.has(name) ? undefined : fact);
}

function topLevelValues(root: SyntaxNode): Map<string, ValueFact | undefined> {
  const out = new Map<string, ValueFact | undefined>();
  for (const statement of root.namedChildren) {
    const decl = statement.childForFieldName('declaration') ?? statement;
    const id = decl.childForFieldName('name');
    switch (decl.type) {
      case 'class_declaration':
        addDeclaration(out, id, { value: 'object', instance: 'object' });
        break;
      case 'function_declaration':
        addDeclaration(out, id, { value: 'object', result: functionResult(decl) });
        break;
      case 'lexical_declaration':
        for (const item of decl.namedChildren) {
          const value =
            decl.firstChild?.type === 'const'
              ? constantValue(item.childForFieldName('value'))
              : undefined;
          addDeclaration(out, item.childForFieldName('name'), { value });
        }
        break;
      case 'function_signature':
      case 'ambient_declaration':
        addDeclaration(out, id ?? decl.lastNamedChild?.childForFieldName('name'));
    }
  }
  return out;
}

/** A straight return in a module-level function can use an immutable outer value.
 * Any local declaration, destructured parameter or conditional keeps the use open. */
function directFunctionModule(subscript: SyntaxNode, name: string): SyntaxNode | undefined {
  let access = subscript;
  while (
    [
      'member_expression',
      'call_expression',
      'subscript_expression',
      'parenthesized_expression',
    ].includes(access.parent?.type ?? '')
  ) {
    if (access.parent.firstNamedChild?.id !== access.id) return;
    access = access.parent;
  }
  const ret = access.parent;
  const body = ret?.parent;
  const fn = body?.parent;
  if (
    ret?.type !== 'return_statement' ||
    body?.type !== 'statement_block' ||
    fn?.type !== 'function_declaration'
  )
    return;
  if (body.namedChildren.some((statement) => !statement.isExtra && statement.id !== ret.id)) return;
  const parameters = fn.childForFieldName('parameters');
  if (
    parameters
      ?.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])
      .some((id) => canonicalTypeScriptName(id.text) === name)
  )
    return;
  const statement = fn.parent?.type === 'export_statement' ? fn.parent : fn;
  return statement.parent?.type === 'program' ? statement.parent : undefined;
}

export function tsDeclaredIndexValue(
  node: SyntaxNode,
  subscript: SyntaxNode,
  facts: TsIndexValueFacts,
): string | undefined {
  const invoked = node.type === 'call_expression';
  const constructed = node.type === 'new_expression';
  const id = node.childForFieldName('function') ?? node.childForFieldName('constructor') ?? node;
  if (id.type !== 'identifier' || (!invoked && !constructed && id.id !== node.id)) return;
  const name = canonicalTypeScriptName(id.text);
  const root = directFunctionModule(subscript, name);
  if (!root) return;
  facts.declarations ??= topLevelValues(root);
  const fact = facts.declarations.get(name);
  if (constructed) return fact?.instance;
  if (invoked) return fact?.result;
  return fact?.value;
}
