import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalName } from './identifiers.js';

interface Value {
  result?: string;
  constant?: string;
  entries?: Set<string>;
}

const NUMERIC = new Set(['Byte', 'Short', 'Int', 'Long', 'Float', 'Double']);
const named = (node: SyntaxNode, kind: string) =>
  node.namedChildren.find((child) => child.type === kind);

function simpleValue(node: SyntaxNode | undefined): string | undefined {
  switch (node?.type) {
    case 'integer_literal':
    case 'bin_literal':
    case 'hex_literal':
      return BigInt.asIntN(32, safeInteger(node.text)) === safeInteger(node.text) ? 'Int' : 'Long';
    case 'long_literal':
      return 'Long';
    case 'string_literal':
    case 'line_string_literal':
      return 'String';
    case 'boolean_literal':
      return 'Boolean';
    case 'character_literal':
      return 'Char';
    case 'real_literal':
      return /f$/i.test(node.text) ? 'Float' : 'Double';
  }
}

function safeInteger(token: string): bigint {
  const clean = token.replaceAll('_', '');
  if (clean.length > 65 || !/^(?:0x[0-9a-f]+|0b[01]+|[0-9]+)$/i.test(clean)) return 1n << 64n;
  return BigInt(clean);
}

function moduleDeclaration(decl: SyntaxNode): [string, Value] | undefined {
  if (decl.type === 'class_declaration') {
    const name = named(decl, 'type_identifier')?.text;
    if (!name) return;
    const entries = named(decl, 'enum_class_body')
      ?.namedChildren.filter((n) => n.type === 'enum_entry')
      .map((n) => named(n, 'simple_identifier')?.text)
      .filter((n): n is string => !!n);
    return [name, { result: '<class>.' + name, entries: new Set(entries) }];
  }
  if (decl.type === 'function_declaration') {
    const name = named(decl, 'simple_identifier')?.text;
    if (!name || decl.childForFieldName('receiver')) return;
    const body = named(decl, 'function_body');
    const exact = body?.firstChild?.type === '=' ? simpleValue(body.firstNamedChild) : undefined;
    const result = named(decl, 'user_type')?.text ?? exact;
    return [name, { result }];
  }
  if (decl.type !== 'property_declaration') return;
  const variable = named(decl, 'variable_declaration');
  const id = variable && named(variable, 'simple_identifier');
  if (!id) return;
  const isConst = named(decl, 'modifiers')?.text.split(/\s+/).includes('const');
  const written = named(variable, 'user_type')?.text;
  return [
    id.text,
    { constant: isConst ? (written ?? simpleValue(decl.lastNamedChild)) : undefined },
  ];
}

function expressionFunction(node: SyntaxNode): SyntaxNode | undefined {
  for (let at = node.parent; at; at = at.parent) {
    if (
      [
        'lambda_literal',
        'anonymous_function',
        'statements',
        'block',
        'if_expression',
        'when_expression',
      ].includes(at.type)
    )
      return;
    if (at.type !== 'function_body') continue;
    const fn = at.parent;
    if (
      at.firstChild?.type === '=' &&
      fn?.type === 'function_declaration' &&
      fn.parent?.type === 'source_file'
    )
      return fn;
    return;
  }
}

function unboundedNames(fn: SyntaxNode): ReadonlySet<string> {
  const names = new Set<string>();
  if (named(fn, 'type_constraints')) return names;
  for (const p of named(fn, 'type_parameters')?.namedChildren ?? []) {
    const type = named(p, 'type_identifier');
    if (type && !p.children.some((c) => c.type === ':')) names.add(type.text);
  }
  return names;
}

function parameters(fn: SyntaxNode): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  const unbounded = unboundedNames(fn);
  for (const p of named(fn, 'function_value_parameters')?.namedChildren ?? []) {
    const id = named(p, 'simple_identifier');
    const type = named(p, 'user_type')?.text;
    if (id)
      out.set(canonicalName(id.text), type && unbounded.has(type) ? '<parameter>.' + type : type);
  }
  return out;
}

function conversionResult(receiver: string | undefined, member: string): string | undefined {
  if (!NUMERIC.has(receiver) || !member.startsWith('to')) return;
  const target = member.slice(2);
  if (NUMERIC.has(target)) return '<conversion>.' + receiver + '.' + target;
}

function identifierValue(
  identifier: string,
  invocation: boolean,
  values: Map<string, Value>,
  params: Map<string, string | undefined>,
): string | undefined {
  const name = canonicalName(identifier);
  if (params.has(name)) {
    const type = params.get(name);
    return !invocation && type?.startsWith('<parameter>.') ? type : undefined;
  }
  const fact = values.get(name);
  return invocation ? fact?.result : fact?.constant;
}

function declaredExpression(
  node: SyntaxNode,
  values: Map<string, Value>,
  params: Map<string, string | undefined>,
): string | undefined {
  const invocation = node.type === 'call_expression';
  const expr = invocation ? node.firstNamedChild : node;
  if (expr?.type === 'simple_identifier') {
    return identifierValue(expr.text, invocation, values, params);
  }
  if (expr?.type !== 'navigation_expression') return;
  const owner = expr.firstNamedChild,
    name = expr.lastNamedChild?.lastNamedChild;
  if (owner?.type !== 'simple_identifier' || name?.type !== 'simple_identifier') return;
  if (invocation) return conversionResult(params.get(owner.text), name.text);
  if (!params.has(owner.text) && values.get(owner.text)?.entries?.has(name.text))
    return '<enum>.' + owner.text;
}

/** Collect immutable top-level facts once, using them only in an expression
 * body with no intervening block, flow narrowing or shadowing parameter. */
export function kotlinIndexValues(root: SyntaxNode): (node: SyntaxNode) => string | undefined {
  const values = new Map<string, Value>();
  for (const decl of root.namedChildren) {
    const fact = moduleDeclaration(decl);
    if (fact) values.set(fact[0], values.has(fact[0]) ? {} : fact[1]);
  }
  const byFunction = new Map<number, Map<string, string | undefined>>();
  return (node) => {
    const fn = expressionFunction(node);
    if (!fn) return;
    const params = byFunction.get(fn.id) ?? parameters(fn);
    byFunction.set(fn.id, params);
    return declaredExpression(node, values, params);
  };
}
