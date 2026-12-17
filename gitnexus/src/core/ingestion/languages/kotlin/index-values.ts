import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { KotlinIndexDeclarations } from './index-operators.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { canonicalName } from './identifiers.js';

const EXPRESSION_SCOPES = new Set(['anonymous_function', 'if_expression', 'when_expression']);

interface Value {
  result?: string;
  constant?: string;
  entries?: Set<string>;
  returnedKeys?: Map<string, number>;
}

const NUMERIC = new Set(['Byte', 'Short', 'Int', 'Long', 'Float', 'Double']);
const named = (node: SyntaxNode, kind: string) =>
  node.namedChildren.find((child) => child.type === kind);

export function simpleValue(node: SyntaxNode | undefined): string | undefined {
  switch (node?.type) {
    case 'prefix_expression':
      return signedLiteralType(node);
    case 'string_literal':
    case 'line_string_literal':
    case 'multi_line_string_literal':
      return 'String';
    case 'boolean_literal':
      return 'Boolean';
    case 'character_literal':
      return 'Char';
    default:
      return node && numericLiteralType(node, false);
  }
}

function signedLiteralType(node: SyntaxNode): string | undefined {
  // Fold all signs before checking width. K2 selects Long for -(-2147483648).
  let negative = false;
  let operand: SyntaxNode | undefined = node;
  while (operand?.type === 'prefix_expression' || operand?.type === 'parenthesized_expression') {
    if (operand.type === 'prefix_expression') {
      const sign = operand.firstChild?.type;
      if (sign === '-') negative = !negative;
      else if (sign !== '+') return;
    }
    operand = operand.namedChildren.find((child) => !child.isExtra);
  }
  // Unsigned literals have no built-in signs. User types can overload them.
  if (!operand || operand.type === 'unsigned_literal') return;
  return numericLiteralType(operand, negative);
}

function signedIntegerLiteralType(node: SyntaxNode, negative: boolean): string | undefined {
  const explicitLong = node.type === 'long_literal';
  if (explicitLong && !node.text.endsWith('L')) return;
  // K2 rejects a magnitude beyond Long.MAX_VALUE before applying signs,
  // but uses the signed value to decide whether Int.MIN_VALUE fits.
  const magnitude = safeInteger(explicitLong ? node.text.slice(0, -1) : node.text);
  if (BigInt.asIntN(64, magnitude) !== magnitude) return;
  const value = negative ? -magnitude : magnitude;
  return !explicitLong && BigInt.asIntN(32, value) === value ? 'Int' : 'Long';
}

function numericLiteralType(node: SyntaxNode, negative: boolean): string | undefined {
  switch (node.type) {
    case 'integer_literal':
    case 'bin_literal':
    case 'hex_literal':
    case 'long_literal':
      return signedIntegerLiteralType(node, negative);
    case 'unsigned_literal': {
      // The grammar keeps the digits in the child. Kotlin accepts u or U,
      // followed only by uppercase L. K2 rejects 1ul and 1Ul at parse time.
      const value = safeInteger(node.firstNamedChild?.text ?? '');
      if (BigInt.asUintN(64, value) !== value) return;
      return node.text.endsWith('L') || value > 0xff_ff_ff_ffn ? 'ULong' : 'UInt';
    }
    case 'real_literal':
      return /f$/i.test(node.text) ? 'Float' : 'Double';
  }
}

function safeInteger(token: string): bigint {
  const clean = token.replaceAll('_', '');
  // A full-width binary literal has 64 digits plus the 0b prefix.
  if (clean.length > 66 || !/^(?:0x[0-9a-f]+|0b[01]+|0|[1-9]\d*)$/i.test(clean)) return 1n << 64n;
  return BigInt(clean);
}

/** Key position for an explicitly returned map on a local generic class. */
function returnedMapKeys(decl: SyntaxNode): Map<string, number> {
  const parameters = named(decl, 'type_parameters')?.namedChildren.map(
    (p) => named(p, 'type_identifier')?.text,
  );
  const keys = new Map<string, number>();
  if (!parameters) return keys;
  for (const method of named(decl, 'class_body')?.namedChildren ?? []) {
    if (method.type !== 'function_declaration' || named(method, 'type_parameters')) continue;
    const name = named(method, 'simple_identifier')?.text,
      written = named(method, 'user_type')?.text;
    if (!name || !written || !/^(?:kotlin\.collections\.)?(?:Map|MutableMap)\s*</.test(written))
      continue;
    const key = typeApplicationArguments(written)?.[0];
    const index = key ? parameters.indexOf(key) : -1;
    const methodName = canonicalName(name);
    keys.set(methodName, keys.has(methodName) ? -1 : index);
  }
  return keys;
}

function moduleProperty(decl: SyntaxNode): [string, Value] | undefined {
  const variable = named(decl, 'variable_declaration');
  const id = variable && named(variable, 'simple_identifier');
  if (!id) return;
  const isConst = /(?:^|\s)const(?:\s|$)/u.test(named(decl, 'modifiers')?.text ?? '');
  const written = named(variable, 'user_type')?.text;
  return [
    canonicalName(id.text),
    { constant: isConst ? (written ?? simpleValue(decl.lastNamedChild)) : undefined },
  ];
}

function moduleDeclaration(decl: SyntaxNode): [string, Value] | undefined {
  if (decl.type === 'class_declaration') {
    const name = named(decl, 'type_identifier')?.text;
    if (!name) return;
    const entries = named(decl, 'enum_class_body')
      ?.namedChildren.filter((n) => n.type === 'enum_entry')
      .map((n) => named(n, 'simple_identifier')?.text)
      .filter((n): n is string => !!n);
    return [
      canonicalName(name),
      {
        result: '<class>.' + canonicalName(name),
        entries: new Set(entries?.map(canonicalName)),
        returnedKeys: returnedMapKeys(decl),
      },
    ];
  }
  if (decl.type === 'function_declaration') {
    const name = named(decl, 'simple_identifier')?.text;
    if (!name || decl.childForFieldName('receiver')) return;
    const body = named(decl, 'function_body');
    const exact = body?.firstChild?.type === '=' ? simpleValue(body.firstNamedChild) : undefined;
    const result = named(decl, 'user_type')?.text ?? exact;
    return [name, { result }];
  }
  if (decl.type === 'property_declaration') return moduleProperty(decl);
}

function straightStatements(child: SyntaxNode, operand: SyntaxNode): boolean {
  const names = new Set(
    [operand, ...operand.descendantsOfType('simple_identifier')].map((n) => n.text),
  );
  for (let prior = child.previousNamedSibling; prior; prior = prior.previousNamedSibling) {
    if (prior.isExtra) continue;
    if (prior.type !== 'property_declaration' || prior.firstChild?.text !== 'val') return false;
    const decl = named(prior, 'variable_declaration'),
      name = decl && named(decl, 'simple_identifier')?.text;
    if (!name || names.has(name) || prior.lastNamedChild?.type !== 'simple_identifier')
      return false;
  }
  return true;
}

function isPlainRun(lambda: SyntaxNode): boolean {
  if (named(lambda, 'lambda_parameters')) return false;
  const suffix = lambda.parent?.parent,
    call = suffix?.parent;
  return (
    suffix?.type === 'call_suffix' &&
    suffix.namedChildCount === 1 &&
    call?.type === 'call_expression' &&
    call.firstNamedChild?.type === 'simple_identifier' &&
    call.firstNamedChild.text === 'run'
  );
}

function topLevelExpressionBody(body: SyntaxNode): SyntaxNode | undefined {
  const fn = body.parent;
  if (
    body.firstChild?.type === '=' &&
    fn?.type === 'function_declaration' &&
    fn.parent?.type === 'source_file' &&
    !fn.children.some((c) => c.type === '.')
  )
    return fn;
}

function expressionFunction(node: SyntaxNode): { fn: SyntaxNode; inRun: boolean } | undefined {
  let inRun = false;
  for (let child = node, at = child.parent; at; child = at, at = at.parent) {
    if (at.type === 'statements' && !straightStatements(child, node)) return;
    if (at.type === 'lambda_literal') {
      if (!isPlainRun(at)) return;
      inRun = true;
    }
    if (EXPRESSION_SCOPES.has(at.type)) return;
    if (at.type !== 'function_body') continue;
    const fn = topLevelExpressionBody(at);
    return fn && { fn, inRun };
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
  const receiver = canonicalName(owner.text),
    member = canonicalName(name.text);
  if (invocation) return conversionResult(params.get(receiver), member);
  if (!params.has(receiver) && values.get(receiver)?.entries?.has(member))
    return '<enum>.' + receiver;
}

function rememberReturnedKey(
  node: SyntaxNode,
  values: Map<string, Value>,
  params: Map<string, string | undefined>,
  facts: KotlinIndexDeclarations,
): void {
  let suffix: SyntaxNode | null = node;
  while (suffix && suffix.type !== 'indexing_suffix') suffix = suffix.parent;
  const access = suffix?.parent;
  const call = access?.firstNamedChild;
  const navigation = call?.firstNamedChild;
  if (call?.type !== 'call_expression' || navigation?.type !== 'navigation_expression') return;
  const receiver = navigation.firstNamedChild,
    member = navigation.lastNamedChild?.lastNamedChild;
  if (receiver?.type !== 'simple_identifier' || member?.type !== 'simple_identifier') return;
  const type = params.get(canonicalName(receiver.text)),
    owner = type && /^(\w+)\s*</.exec(type)?.[1];
  if (!owner) return;
  const index = values.get(owner)?.returnedKeys?.get(canonicalName(member.text));
  if (index === undefined || index < 0) return;
  const key = typeApplicationArguments(type)?.[index];
  if (key)
    facts.returnedKeys[`${access.startPosition.row + 1}:${access.startPosition.column}`] = key;
}

/** Collect immutable top-level facts once, using them only in an expression
 * body, including unshadowed lexical names in ordinary run blocks. */
export function kotlinIndexValues(
  root: SyntaxNode,
  facts: KotlinIndexDeclarations,
): (node: SyntaxNode) => string | undefined {
  const values = new Map<string, Value>();
  for (const decl of root.namedChildren) {
    const fact = moduleDeclaration(decl);
    if (fact) values.set(fact[0], values.has(fact[0]) ? {} : fact[1]);
  }
  const byFunction = new Map<number, Map<string, string | undefined>>();
  return (node) => {
    const site = expressionFunction(node);
    if (!site) return;
    const { fn, inRun } = site;
    const params = byFunction.get(fn.id) ?? parameters(fn);
    byFunction.set(fn.id, params);
    rememberReturnedKey(node, values, params, facts);
    const value = declaredExpression(node, values, params);
    return value && inRun ? '<run>.' + value : value;
  };
}
