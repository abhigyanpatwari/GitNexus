import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  canonicalTypeScriptName,
  constAssertionOperand,
  numericLiteralValue,
  unwrapLiteral,
} from './identifiers.js';

const PRIMITIVE_RESULTS = new Set(['boolean', 'number', 'symbol', 'bigint', 'object']);
const DECLARATION_NAMES = new Set(['identifier', 'type_identifier']);
const SIGNS = new Set(['+', '-']);

interface ValueFact {
  readonly value?: string;
  readonly result?: string;
  readonly instance?: string;
  readonly numeric?: number;
  readonly declaredAt?: number;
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
  if (annotation) return PRIMITIVE_RESULTS.has(annotation) ? annotation : undefined;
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
  if (!id || !DECLARATION_NAMES.has(id.type)) return;
  const name = canonicalTypeScriptName(id.text);
  out.set(name, out.has(name) ? undefined : fact);
}

function addLexicalValues(decl: SyntaxNode, out: Map<string, ValueFact | undefined>): void {
  const immutable = decl.firstChild?.type === 'const';
  for (const item of decl.namedChildren) {
    const initializer = immutable ? item.childForFieldName('value') : null;
    const bare = unwrapLiteral(initializer);
    const literal = unwrapLiteral(constAssertionOperand(bare) ?? bare);
    const numeric = literal?.type === 'number' ? numericLiteralValue(literal.text) : undefined;
    addDeclaration(out, item.childForFieldName('name'), {
      value: constantValue(initializer),
      declaredAt: item.startIndex,
      numeric: typeof numeric === 'number' ? numeric : undefined,
    });
  }
}

const moduleValues = new WeakMap<SyntaxNode, Map<string, ValueFact | undefined>>();
function topLevelValues(root: SyntaxNode): Map<string, ValueFact | undefined> {
  const previous = moduleValues.get(root);
  if (previous) return previous;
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
        addLexicalValues(decl, out);
        break;
      case 'function_signature':
      case 'ambient_declaration':
        addDeclaration(out, id ?? decl.lastNamedChild?.childForFieldName('name'));
    }
  }
  moduleValues.set(root, out);
  return out;
}

/** Class keys are evaluated while the class is declared, so a later const
 * cannot supply a key. Inner classes can have different lexical bindings. */
export function declaredClassKey(key: SyntaxNode): string | undefined {
  const id = unwrapLiteral(key);
  if (id?.type !== 'identifier') return;
  const owner = key.parent?.parent?.parent;
  if (owner?.type !== 'class_declaration' && owner?.type !== 'abstract_class_declaration') return;
  const statement = owner.parent?.type === 'export_statement' ? owner.parent : owner;
  const root = statement.parent;
  if (root?.type !== 'program') return;
  const fact = topLevelValues(root).get(canonicalTypeScriptName(id.text));
  if (
    fact?.numeric !== undefined &&
    fact.declaredAt !== undefined &&
    fact.declaredAt < owner.startIndex
  )
    return String(fact.numeric);
}

const LEADING_PATH = new Set([
  'member_expression',
  'call_expression',
  'subscript_expression',
  'parenthesized_expression',
  'expression_statement',
  'return_statement',
]);

function safeSibling(statement: SyntaxNode, name: string): boolean {
  if (statement.isExtra) return true;
  if (statement.type !== 'lexical_declaration' || statement.firstChild?.type !== 'const')
    return false;
  return statement.namedChildren.every((decl) => {
    const id = decl.childForFieldName('name'),
      value = decl.childForFieldName('value');
    return (
      id?.type === 'identifier' &&
      canonicalTypeScriptName(id.text) !== name &&
      (value?.type === 'identifier' || constantValue(value) !== undefined)
    );
  });
}

function hasParameter(fn: SyntaxNode, name: string): boolean {
  const single = fn.childForFieldName('parameter');
  if (single?.type === 'identifier' && canonicalTypeScriptName(single.text) === name) return true;
  const parameters = fn.childForFieldName('parameters');
  return (
    parameters
      ?.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])
      .some((id) => canonicalTypeScriptName(id.text) === name) === true
  );
}

function outerAccess(child: SyntaxNode, parent: SyntaxNode, name: string): boolean {
  if (LEADING_PATH.has(parent.type)) return parent.firstNamedChild?.id === child.id;
  if (parent.type === 'statement_block')
    return parent.namedChildren.every(
      (statement) => statement.id === child.id || safeSibling(statement, name),
    );
  return (
    parent.type === 'arrow_function' &&
    parent.childForFieldName('body')?.id === child.id &&
    !hasParameter(parent, name)
  );
}

/** An immutable module value remains visible through an immediately invoked closure
 * or a block of simple declarations unless a parameter or a local shadows it. */
function outerTsFunction(subscript: SyntaxNode, name: string): SyntaxNode | undefined {
  for (
    let child = subscript, parent = child.parent;
    parent;
    child = parent, parent = parent.parent
  ) {
    if (parent.type === 'function_declaration') {
      const statement = parent.parent?.type === 'export_statement' ? parent.parent : parent;
      if (statement.parent?.type === 'program') return parent;
    }
    if (!outerAccess(child, parent, name)) return;
  }
}

export function outerTsIndexParameter(subscript: SyntaxNode, name: string): boolean {
  const fn = outerTsFunction(subscript, name);
  return !!fn && hasParameter(fn, name);
}

function enumMemberToken(node: SyntaxNode): string | undefined {
  if (node.type !== 'member_expression') return;
  const owner = node.childForFieldName('object'),
    member = node.childForFieldName('property');
  if (owner?.type !== 'identifier' || member?.type !== 'property_identifier') return;
  const names = [owner, member].map((id) => canonicalTypeScriptName(id.text));
  if (names.every((n) => /^[$a-zA-Z_][$\w]{0,62}$/.test(n))) return '<enum>.' + names.join('.');
}

function moduleValue(
  subscript: SyntaxNode,
  name: string,
  facts: TsIndexValueFacts,
): ValueFact | undefined {
  const fn = outerTsFunction(subscript, name);
  if (!fn || hasParameter(fn, name)) return;
  const statement = fn.parent?.type === 'export_statement' ? fn.parent : fn;
  const root = statement.parent;
  if (!root) return;
  facts.declarations ??= topLevelValues(root);
  return facts.declarations.get(name);
}

function valueAccess(node: SyntaxNode) {
  const unary = node.type === 'unary_expression' && SIGNS.has(node.firstChild?.type);
  const negative = unary && node.firstChild?.type === '-';
  if (unary) node = node.childForFieldName('argument') ?? node;
  const invoked = node.type === 'call_expression';
  const constructed = node.type === 'new_expression';
  const id = node.childForFieldName('function') ?? node.childForFieldName('constructor') ?? node;
  if (id.type !== 'identifier' || (!invoked && !constructed && id.id !== node.id)) return;
  const name = canonicalTypeScriptName(id.text);
  return { name, unary, negative, invoked, constructed };
}

export function tsDeclaredIndexValue(
  node: SyntaxNode,
  subscript: SyntaxNode,
  facts: TsIndexValueFacts,
  numericKey: (value: string) => string | undefined,
): string | undefined {
  if (node.type === 'member_expression') return enumMemberToken(node);
  const access = valueAccess(node);
  if (!access) return;
  const { name, unary, negative, invoked, constructed } = access;
  const fact = moduleValue(subscript, name, facts);
  if (fact?.numeric !== undefined && !invoked && !constructed)
    return numericKey(String(negative ? -fact.numeric : fact.numeric));
  if (unary) return fact?.value === 'number' ? 'number' : undefined;
  if (constructed) return fact?.instance;
  if (invoked) return fact?.result;
  return fact?.value;
}
