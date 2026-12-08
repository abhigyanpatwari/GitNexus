import { createHash } from 'node:crypto';
import type { IndexOperand } from 'gitnexus-shared';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { indexOnlyElementType } from '../../type-extractors/shared.js';
import { decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  canonicalTypeScriptName,
  literalMethodName,
  numericLiteralValue,
  signedNumericLiteral,
} from './identifiers.js';
import { allowsImplicitIndex, projectAugmentsArray } from './global-declarations.js';
import {
  boundIndexSignature,
  indexKeyType,
  signatureElement,
  type IndexKeyType,
  type IndexProperty,
} from './index-signatures.js';

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
type StatementEvidence = Map<string, Map<number, boolean>>;
interface BindingEvidence {
  parameters: StatementEvidence;
  bindings: StatementEvidence;
}

function parameterNamed(owner: SyntaxNode | null, name: string): SyntaxNode | undefined {
  return owner?.childForFieldName('parameters')?.namedChildren.find((parameter) => {
    const binding = parameter.childForFieldName('pattern');
    return binding?.type === 'identifier' && canonicalTypeScriptName(binding.text) === name;
  });
}

function simpleReceiver(node: SyntaxNode | null): boolean {
  while (node && node.type !== 'identifier' && node.type !== 'this') {
    if (node.type === 'call_expression' && !node.childForFieldName('arguments')?.namedChildCount) {
      node = node.childForFieldName('function');
      continue;
    }
    if (node.type === 'subscript_expression') {
      const key = node.childForFieldName('index');
      if (!key || !['identifier', 'number', 'string'].includes(key.type)) return false;
    } else if (node.type !== 'member_expression') return false;
    node = node.childForFieldName('object');
  }
  return node !== null;
}

function preservesIndexType(statement: SyntaxNode, name: string): boolean {
  if (statement.type === 'comment') return true;
  if (
    statement.type !== 'expression_statement' &&
    statement.type !== 'lexical_declaration' &&
    statement.type !== 'variable_declaration'
  )
    return false;
  return !statement
    .descendantsOfType('identifier')
    .some(
      (id) =>
        canonicalTypeScriptName(id.text) === name &&
        id.parent?.childForFieldName('index')?.id !== id.id,
    );
}

/** Each statement's result for a name is fixed within this parse. Share it
 * across uses, including sites visited in a different order by the query. */
function evidenceBefore(
  statement: SyntaxNode,
  name: string,
  cache: StatementEvidence,
  initial: boolean,
  changed: (previous: SyntaxNode) => boolean | undefined,
): boolean {
  let facts = cache.get(name);
  if (!facts) {
    facts = new Map();
    cache.set(name, facts);
  }
  const pending: number[] = [];
  let result = initial;
  for (
    let previous = statement.previousNamedSibling;
    previous;
    previous = previous.previousNamedSibling
  ) {
    const known = facts.get(previous.id);
    if (known !== undefined) {
      result = known;
      break;
    }
    pending.push(previous.id);
    const fact = changed(previous);
    if (fact !== undefined) {
      result = fact;
      break;
    }
  }
  for (const id of pending) facts.set(id, result);
  return result;
}

function initialParameter(
  statement: SyntaxNode,
  owner: SyntaxNode | null,
  name: string,
  evidence: BindingEvidence,
): boolean {
  if (parameterNamed(owner, name)?.childForFieldName('type')?.lastNamedChild?.text !== 'string')
    return false;
  return evidenceBefore(statement, name, evidence.parameters, true, (previous) => {
    if (!preservesIndexType(previous, name)) return false;
  });
}

function localIndexType(
  declaration: SyntaxNode,
  owner: SyntaxNode | null,
  evidence: BindingEvidence,
): boolean {
  const type = declaration.childForFieldName('type')?.lastNamedChild;
  if (!type) return false;
  if (type.text !== 'string') return true;
  const value = declaration.childForFieldName('value');
  if (!value) return true;
  if (value.type === 'identifier')
    return initialParameter(
      declaration.parent,
      owner,
      canonicalTypeScriptName(value.text),
      evidence,
    );
  // An explicitly annotated string initialized by a literal retains its broad
  // type here. A test or assertion between the declaration and use can narrow it.
  return literalMethodName(value) !== undefined;
}

/** A test, assignment or assertion can narrow an annotation to a numeric key. */
function unchangedBinding(
  statement: SyntaxNode,
  owner: SyntaxNode | null,
  name: string,
  evidence: BindingEvidence,
): boolean {
  const parameter = parameterNamed(owner, name) !== undefined;
  return evidenceBefore(statement, name, evidence.bindings, parameter, (previous) => {
    const local = previous.namedChildren.find(
      (child) =>
        child.type === 'variable_declarator' &&
        canonicalTypeScriptName(child.childForFieldName('name')?.text ?? '') === name,
    );
    if (local) return localIndexType(local, owner, evidence);
    if (!preservesIndexType(previous, name)) return false;
  });
}

function isDeclaredIndexType(
  subscript: SyntaxNode,
  name: string,
  evidence: BindingEvidence,
): boolean {
  if (!simpleReceiver(subscript.childForFieldName('object'))) return false;
  let node = subscript;
  for (let parent = node.parent; parent; parent = node.parent) {
    if (parent.type === 'arrow_function') return parameterNamed(parent, name) !== undefined;
    if (parent.type === 'statement_block') {
      const owner = parent.parent;
      return unchangedBinding(node, owner, name, evidence);
    }
    // Do not cross a condition, an argument evaluated after another expression,
    // or the right operand of a short-circuit expression.
    if (parent.firstNamedChild?.id !== node.id || !RECEIVER_PATH.has(parent.type)) return false;
    node = parent;
  }
  return false;
}

const RECEIVER_PATH = new Set([
  'subscript_expression',
  'member_expression',
  'call_expression',
  'parenthesized_expression',
  'expression_statement',
  'return_statement',
]);

function stringKey(value: string | undefined): 'string' | 'numeric-string' | undefined {
  if (value === undefined) return;
  return String(Number(value)) === value ? 'numeric-string' : 'string';
}

/** Hash UTF-16 code units so even lone surrogates retain distinct identities. */
function propertyToken(name: string): string {
  if (name.length <= 64 && /^[$\w]+$/.test(name)) return 'p:' + name;
  return 'h:' + createHash('sha256').update(name, 'utf16le').digest('hex');
}

const objectProperties = new Set(Object.getOwnPropertyNames(Object.prototype).map(propertyToken));
const arrayProperties = new Set(Object.getOwnPropertyNames(Array.prototype).map(propertyToken));

function literalStringKey(name: string | undefined): string | undefined {
  if (name === undefined) return;
  const token = propertyToken(name);
  return stringKey(name) === 'numeric-string' ? 'n:' + token : token;
}

function literalIndexType(node: SyntaxNode): string | undefined {
  switch (node.type) {
    case 'true':
    case 'false':
      return 'boolean';
    case 'null':
      return 'null';
    case 'string':
    case 'template_string':
      return literalStringKey(literalMethodName(node));
    case 'number':
    case 'unary_expression': {
      const spelling =
        node.type === 'number' ? node.text : signedNumericLiteral(node, 'property-key');
      if (spelling !== undefined) {
        const value = numericLiteralValue(spelling);
        if (typeof value === 'number') return 'n:' + propertyToken(String(value));
        if (typeof value === 'bigint') return 'bigint';
      }
    }
  }
}

export function createTsIndexOperandClassifier(
  scriptLanguage?: string,
): ((subscript: SyntaxNode) => IndexOperand | undefined) | undefined {
  // An unannotated Vue script uses the TS grammar to parse JavaScript.
  if (scriptLanguage === '') return;
  const evidence: BindingEvidence = { parameters: new Map(), bindings: new Map() };
  return (subscript) => tsIndexOperand(subscript, evidence);
}

function tsIndexOperand(
  subscript: SyntaxNode,
  evidence: BindingEvidence,
): IndexOperand | undefined {
  let node = subscript.childForFieldName('index');
  while (node?.type === 'parenthesized_expression') {
    node = node.namedChildren.find((child) => child.type !== 'comment') ?? null;
  }
  if (!node) return;
  if (node.type === 'identifier') {
    const name = canonicalTypeScriptName(node.text);
    if (isDeclaredIndexType(subscript, name, evidence)) return { kind: 'binding', value: name };
    return;
  }
  const value = literalIndexType(node);
  if (value) return { kind: 'literal', value };
}

function builtinArray(type: string, name: string, via: IndexRoute): boolean {
  if (type.endsWith('[]')) {
    const context = via.declarationContext;
    return (
      !context ||
      ![context.scope, context.useSite.inScope].some((scope) =>
        projectAugmentsArray(scope, context.indexes),
      )
    );
  }
  return (name === 'Array' || name === 'ReadonlyArray') && !via.hasDeclaration?.(name);
}

type OperandType = IndexKeyType | 'numeric-string' | 'invalid';

function operandType(spelling: string): OperandType | undefined {
  if (['boolean', 'true', 'false', 'bigint', 'null', 'undefined'].includes(spelling))
    return 'invalid';
  if (spelling === 'numeric-string' || spelling.startsWith('n:')) return 'numeric-string';
  if (spelling.startsWith('p:') || spelling.startsWith('h:')) return 'string';
  const named = indexKeyType(spelling);
  if (named) return named;
  return stringKey(decodeStringLiteral(spelling) ?? undefined);
}

function builtinKey(container: string, name: string, via: IndexRoute): IndexKeyType | undefined {
  if (builtinArray(container, name, via)) return 'number';
  if (name === 'Record' && !via.hasDeclaration?.(name))
    return indexKeyType(typeApplicationArguments(container)?.[0]);
}

function matchesIndex(key: IndexKeyType, operand: OperandType): boolean {
  if (operand === 'number' || operand === 'numeric-string')
    return key === 'number' || key === 'string';
  return operand === key;
}

function mayNameProperty(
  properties: readonly IndexProperty[] | undefined,
  operand: NonNullable<IndexRoute['operand']>,
  token: string | undefined,
): IndexProperty | 'unknown' | undefined {
  if (!properties) return;
  // An older cache may have recorded the presence or names of members without their types.
  if (!Array.isArray(properties) || typeof properties[0] === 'string') return 'unknown';
  if (operand.kind === 'literal' && operand.value === 'string') return 'unknown';
  if (operand.kind === 'type') {
    const name = decodeStringLiteral(operand.value);
    return properties.find((property) => property.name === name);
  }
  if (token) return properties.find((property) => propertyToken(property.name) === token);
}

function exactProperty(operand: NonNullable<IndexRoute['operand']>): string | undefined {
  if (operand.kind === 'literal')
    return operand.value.startsWith('n:') ? operand.value.slice(2) : operand.value;
  const name = decodeStringLiteral(operand.value);
  if (name !== null) return propertyToken(name);
}

function namedElement(
  container: string,
  name: string,
  via: IndexRoute,
  token: string | undefined,
  previous: string | undefined,
): string | undefined {
  const context = via.declarationContext;
  // An Array member, such as length or push, is not the element the array holds.
  const arrayMember =
    token &&
    (arrayProperties.has(token) || objectProperties.has(token)) &&
    builtinArray(container, name, via);
  if (arrayMember) return via.rejectOperand?.();
  if (token && objectProperties.has(token)) return previous;
  if (
    via.hasDeclaration?.('Object') ||
    allowsImplicitIndex(context.useSite.inScope, context.indexes)
  )
    return previous;
  return via.rejectOperand?.();
}

function checkedTsElement(
  container: string,
  via: ElementAccessRoute,
  previous: string | undefined,
): string | undefined {
  if (via.kind !== 'index' || !via.operand) return previous;
  const operand = operandType(via.operand.value);
  if (operand === 'invalid') return via.rejectOperand?.();
  const context = via.declarationContext;
  if (!operand || !context) return previous;
  const name = container.split('<', 1)[0].trim();
  const signature = boundIndexSignature(name, context);
  const key = signature?.key ?? builtinKey(container, name, via);
  const token = exactProperty(via.operand);
  const member = mayNameProperty(signature?.namedProperties, via.operand, token);
  if (member === 'unknown') return previous;
  if (member && signature) return signatureElement(signature, container, context, member.value);
  if (!key) return previous;
  if (matchesIndex(key, operand)) {
    return signature?.value
      ? signatureElement(signature, container, context, signature.value)
      : previous;
  }
  return namedElement(container, name, via, token, previous);
}

export function tsElementType(container: string, via: ElementAccessRoute): string | undefined {
  return checkedTsElement(container, via, indexOnlyElementType(container, via));
}

/** A validator can follow written arrays, built-ins and declared signatures through nested indices. */
export function validateTsIndexElement(
  container: string,
  via: ElementAccessRoute,
): string | undefined {
  if (via.kind !== 'index') return;
  const name = container.split('<', 1)[0].trim();
  let element: string | undefined;
  if (builtinArray(container, name, via)) {
    element = container.endsWith('[]')
      ? container.slice(0, -2).trimEnd()
      : typeApplicationArguments(container)?.[0];
  } else if (name === 'Record' && !via.hasDeclaration?.(name)) {
    element = typeApplicationArguments(container)?.[1];
  }
  return checkedTsElement(container, via, element);
}
