import type { TypeParameter } from 'gitnexus-shared';
import type { CallNullMode } from './global-declarations.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { syntaxOffsets, withoutTypeComments } from '../../utils/type-parameters.js';
import { unwrapTransparentReceiver } from '../../utils/call-analysis.js';
import { decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import {
  canonicalTypeScriptName,
  stringMethodName,
  constAssertionOperand,
  templatePieceText,
  unwrapLiteral,
  numericLiteralValue,
  numericType,
  unwrappedType,
  primitiveInitializerType,
  signedNumericLiteral,
} from './identifiers.js';
import { namedUnion } from './receiver-guards.js';

const scalarConstraints = new Set([
  'string',
  'number',
  'boolean',
  'bigint',
  'symbol',
  'null',
  'undefined',
]);

export function isAnyOrNever(type: string | undefined) {
  return type === 'any' || type === 'never';
}

// These names keep their built-in meaning in a type argument even when
// a value import uses the same spelling.
export function isTypeKeyword(type: string | undefined) {
  return (
    type !== undefined &&
    (scalarConstraints.has(type) ||
      isAnyOrNever(type) ||
      type === 'object' ||
      type === 'unknown' ||
      type === 'void')
  );
}

/** Preserve argument positions. 'any' and 'never' can satisfy a scalar
 * constraint, and a reference may name a type parameter or an alias. */
function constructionType(argument: SyntaxNode, preserveNames: boolean): string {
  const type = unwrappedType(argument);
  if (!type) return '';
  if (type.type === 'predefined_type') {
    const name = type.text;
    return !preserveNames && isAnyOrNever(name) ? '' : name;
  }
  if (type.type === 'type_identifier' && type.text === 'bigint') return 'bigint';
  if (type.type !== 'literal_type') return preserveNames ? explicitArgumentName(type) : '';
  const value = type.firstNamedChild;
  if (preserveNames && (value?.type === 'undefined' || isLiteralParameter(type.text)))
    return type.text;
  const signed = value && signedNumericLiteral(value);
  return signed ? numericType(signed) : (primitiveInitializerType(value) ?? '');
}

/** A union is scalar evidence only if every arm is self-contained. */
function explicitArgumentName(type: SyntaxNode) {
  if (type.type === 'type_identifier' || type.type === 'nested_type_identifier')
    return resultTypeArgument(type);
  const parts = namedUnion(type, true);
  return parts?.every((part) => assertedArgument(part) !== null) ? parts.join('|') : '';
}

/** Only retain result arguments whose nominal components are known. */
export function resultTypeArgument(type: SyntaxNode): string {
  if (type.type === 'type_identifier' || type.type === 'nested_type_identifier')
    return canonicalTypeScriptName(type.text);
  if (type.type === 'intersection_type') {
    const parts = type.namedChildren.filter((node) => !node.isExtra);
    if (parts.length === 2 && parts.every((part) => part.type === 'type_identifier'))
      return parts.map((part) => canonicalTypeScriptName(part.text)).join(' & ');
  }
  if (type.type === 'generic_type') {
    const base = type.childForFieldName('name');
    const args = type
      .childForFieldName('type_arguments')
      ?.namedChildren.filter((node) => !node.isExtra);
    if (
      base?.type === 'type_identifier' &&
      args?.length === 1 &&
      args[0].type === 'type_identifier'
    )
      return canonicalTypeScriptName(base.text) + '<' + canonicalTypeScriptName(args[0].text) + '>';
  }
  return '';
}

export function constructionTypes(types: SyntaxNode, preserveNames = false): string[] {
  return types.namedChildren
    .filter((type) => !type.isExtra)
    .map((arg) => constructionType(arg, preserveNames));
}

export function acceptsConstructionTypes(
  parameters: readonly TypeParameter[] | undefined,
  supplied: true | readonly string[] | undefined,
  strictNullChecks = true,
) {
  if (!supplied) return true;
  if (!parameters?.length) return false;
  if (supplied === true) return true;
  if (supplied.length > parameters.length) return false;
  return parameters.every(({ bound, defaultType }, i) => {
    if (i >= supplied.length) return defaultType !== undefined;
    const type = supplied[i];
    if (!strictNullChecks && (type === 'null' || type === 'undefined')) return true;
    return !type || !bound || !scalarConstraints.has(bound) || type === bound || isAnyOrNever(type);
  });
}

/** Infer a TypeScript argument expression's static type from literal
 *  shapes. Returns `''` when the arg has no statically-derivable type
 *  (identifiers, member accesses, etc.) — consumers treat unknown as
 *  any-match during overload narrowing. */
export function inferArgType(argNode: SyntaxNode): string {
  switch (argNode.type) {
    case 'number':
      return numericType(argNode.text);
    case 'unary_expression': {
      const number = signedNumericLiteral(argNode);
      if (number === undefined) return '';
      return numericType(number);
    }
    case 'string':
    case 'template_string':
      return 'string';
    case 'true':
    case 'false':
      return 'boolean';
    case 'null':
      return 'null';
    case 'undefined':
      return 'undefined';
    case 'array':
      return 'Array';
    case 'object':
      return 'object';
    case 'regex':
      return 'RegExp';
    case 'new_expression': {
      const ctor = argNode.childForFieldName('constructor');
      return ctor?.text ?? '';
    }
    default:
      return '';
  }
}

/** A tag receives a template object, then one value per direct substitution.
 * Keep the template node in slot zero so callable-flow indices agree with arity. */
export function tsJsCallArguments(call: SyntaxNode): SyntaxNode[] {
  const list = call.childForFieldName('arguments');
  if (!list) return [];
  if (list.type !== 'template_string')
    return list.namedChildren.filter((node) => node.type !== 'comment');
  const args = [list];
  for (const child of list.namedChildren) {
    if (child.type !== 'template_substitution') continue;
    const value = child.namedChildren.find((node) => node.type !== 'comment');
    args.push(value ?? child);
  }
  return args;
}

export interface ArgumentGuard {
  narrowed?: string;
  /** Excluded literal spelling, typeof result or the nullish pair from != null. */
  exclude?: string;
  /** Equality with null or undefined is sensitive to strictNullChecks. */
  equalsNullish?: 'null' | 'undefined' | 'nullish';
  truth?: boolean;
  /** A coercive comparison does not establish the type of an unknown operand. */
  looseEquality?: true;
}

export type ArgumentEvidence =
  | string
  | (ArgumentGuard & {
      binding: string;
      optional?: boolean;
      widened?: string;
      assigned?: string;
      /** Value contributed by a second, reachable assignment path. */
      branch?: string;
      union?: readonly string[];
    })
  | { deferredTemplate: true }
  | { templateObject: true }
  | { fields: [string, string][] }
  /** Complete literal keys for a write, with no evidence for overload selection. */
  | { assignedKeys: string[] }
  | { parameters: number }
  | {
      spread: string | null;
      tupleLength?: number;
      types?: string[];
      literals?: (string | null)[];
      /** One repeated type, never evidence of a fixed number of elements. */
      elementType?: string;
    };
export type ArgumentCompatibility = boolean | 'assignable' | undefined;
export type CallEvidence = Record<string, (ArgumentEvidence | null)[]>;

export { sourceRangeKey as callRangeKey } from '../../utils/ast-helpers.js';

function visitFieldWrites(arg: ArgumentEvidence | null, visit: (key: string | null) => void) {
  if (!arg || typeof arg !== 'object') return false;
  if ('fields' in arg) {
    for (const [field] of arg.fields) visit(stringMethodName(field));
  } else if ('assignedKeys' in arg) {
    for (const key of arg.assignedKeys) visit(key);
  } else return false;
  return true;
}

/** A spread or unresolved computed key may overwrite any member. */
export function visitMutatedKeys(
  name: string,
  args: CallEvidence[string] | undefined,
  visit: (key: string | null) => void,
) {
  if (name !== 'assign' && name !== 'defineProperties') {
    const prop = args?.[1];
    const value = typeof prop === 'string' ? literalValue(prop) : undefined;
    return visit(typeof value === 'string' ? stringMethodName(value) : null);
  }
  if (!args) return visit(null);
  for (let i = 1; i < args.length; i++) {
    if (!visitFieldWrites(args[i], visit)) return visit(null);
  }
}

/** Only record a fresh object when every key and value type is known. */
function objectEvidence(
  arg: SyntaxNode,
  typeOf: (node: SyntaxNode) => string,
): ArgumentEvidence | null {
  const fields: [string, string][] = [];
  for (const member of arg.namedChildren) {
    if (member.type === 'comment') continue;
    const key = member.childForFieldName('key');
    const value = member.childForFieldName('value');
    if (member.type !== 'pair' || !key || !value) return null;
    let name: string | null = null;
    if (key.type === 'property_identifier') name = canonicalTypeScriptName(key.text);
    else if (key.type === 'string') name = decodeStringLiteral(key.text);
    const type = typeOf(value);
    if (name === null || !type) return null;
    fields.push([name, type]);
  }
  return { fields };
}

function arrowEvidence(arg: SyntaxNode): ArgumentEvidence | null {
  const single = arg.childForFieldName('parameter');
  if (single?.type === 'identifier') return { parameters: 1 };
  const parameters = arg
    .childForFieldName('parameters')
    ?.namedChildren.filter((node) => node.type !== 'comment');
  if (
    !parameters?.every(
      (node) =>
        node.type === 'required_parameter' &&
        !node.childForFieldName('type') &&
        !node.childForFieldName('value') &&
        node.childForFieldName('pattern')?.type === 'identifier',
    )
  )
    return null;
  return { parameters: parameters.length };
}

type TemplateLookup = (node: SyntaxNode, saved: boolean) => string | undefined;

/** A contextual template can preserve literal substitutions. In a plain
 * const initializer the compiler widens booleans, null and bigint to string. */
function staticTemplateLiteral(value: SyntaxNode, saved: boolean, lookup?: TemplateLookup) {
  let text = '';
  for (const part of value.namedChildren) {
    if (part.type !== 'template_substitution') {
      const piece = templatePieceText(part);
      if (piece === null) return null;
      text += piece;
      continue;
    }
    const spelling = templateSubstitution(part, saved, lookup);
    if (!spelling || spelling === 'string') return spelling ?? null;
    const item = literalValue(spelling);
    if (item === undefined && spelling !== 'undefined' && spelling !== 'null') return null;
    text += String(item ?? spelling);
  }
  return JSON.stringify(text);
}

function templateSubstitution(part: SyntaxNode, saved: boolean, lookup?: TemplateLookup) {
  const expression = unwrapLiteral(
    part.namedChildren.find((child) => child.type !== 'comment') ?? null,
  );
  if (!expression) return;
  const spelling = interpolatedSpelling(expression, saved, lookup);
  if (!saved || !spelling || spelling === 'string') return spelling;
  const value = literalValue(spelling);
  return typeof value === 'number' || typeof value === 'string' ? spelling : 'string';
}

function interpolatedSpelling(expression: SyntaxNode, saved: boolean, lookup?: TemplateLookup) {
  const fixed = constAssertionOperand(expression);
  if (fixed && saved) return 'string';
  const operand = fixed ?? expression;
  if (operand.type === 'unary_expression') return signedNumericLiteral(operand);
  if (
    operand.type === 'null' ||
    operand.type === 'string' ||
    operand.type === 'number' ||
    operand.type === 'true' ||
    operand.type === 'false'
  )
    return operand.text;
  if (
    operand.type === 'as_expression' &&
    operand.lastNamedChild?.type === 'predefined_type' &&
    operand.lastNamedChild.text === 'string'
  )
    return 'string';
  return lookup?.(operand, saved);
}

export function argumentLiteral(
  value: SyntaxNode,
  saved = false,
  lookup?: TemplateLookup,
): string | null {
  if (value.type === 'unary_expression') return signedNumericLiteral(value) ?? null;
  if (value.type !== 'template_string') return value.text;
  return staticTemplateLiteral(value, saved, lookup);
}

export function constTupleSpread(value: SyntaxNode): ArgumentEvidence | undefined {
  const operand = constAssertionOperand(value);
  if (operand) return arraySpread(unwrapTransparentReceiver(operand), 'const');
}

// A saved array can grow or shrink. Only its widened element type survives.
// For an assertion, also require every source element to support that type.
export function openArraySpread(value: SyntaxNode): ArgumentEvidence | undefined {
  if (value.type === 'array') return arraySpread(value, 'open');
  if (value.type !== 'as_expression' && value.type !== 'type_assertion') return;
  const written = assertionType(value);
  if (!written?.endsWith('[]')) return;
  const element = written
    .slice(0, -2)
    .replace(/^readonly\s+/u, '')
    .trim();
  if (!scalarConstraints.has(element)) return;
  const sides = value.namedChildren.filter((node) => !node.isExtra);
  const operand = value.type === 'as_expression' ? sides[0] : sides[1];
  if (operand) return arraySpread(unwrapTransparentReceiver(operand), 'open', element);
}

// An inline array contributes individual positions. Its elements widen
// unless the source explicitly preserves their literal types.
export function arraySpread(
  array: SyntaxNode,
  mode: 'inline' | 'const' | 'open',
  asserted?: string,
): ArgumentEvidence | undefined {
  if (array.type !== 'array' || array.hasError) return;
  const items = array.children.filter((node) => node.type !== 'comment');
  if (items.some((node) => node.type === 'spread_element')) return;
  const tupleLength = inlineTupleLength(items);
  const elements = items.filter((node) => node.isNamed);
  if (mode === 'open') {
    const elementType = asserted ?? primitiveInitializerType(elements[0]);
    if (
      elementType &&
      elements.length === tupleLength &&
      elements.every((item) => primitiveInitializerType(item) === elementType)
    )
      return { spread: null, elementType };
    return;
  }
  const types = elements.map(primitiveInitializerType);
  if (types.length === tupleLength && types.every((item) => item !== undefined)) {
    const literals =
      mode === 'const' ? elements.map((element) => argumentLiteral(element)) : undefined;
    return { spread: null, tupleLength, types, literals };
  }
  return { spread: null, tupleLength };
}

/** A const assertion on an array literal fixes its length, including elisions. */
function inlineTupleLength(items: readonly SyntaxNode[]): number {
  const commas = items.filter((node) => node.type === ',').length;
  return commas + (items.at(-2)?.isNamed ? 1 : 0);
}

/** Parentheses preserve the operand unless a JSDoc cast owns that pair.
 * A type assertion supplies its declared type. A const assertion or
 * satisfies expression preserves the literal for overload selection. */
export function argumentOperand(
  node: SyntaxNode,
  jsDocCast?: (node: SyntaxNode) => string | undefined,
): SyntaxNode | string | null {
  let value: SyntaxNode | null = node;
  while (value) {
    if (value.type === 'parenthesized_expression') {
      const cast = jsDocCast?.(value);
      if (cast !== undefined && cast !== 'const') return cast;
      value = value.namedChildren.find((child) => child.type !== 'comment') ?? null;
      continue;
    }
    if (value.type === 'satisfies_expression') {
      value = value.firstNamedChild;
      continue;
    }
    if (value.type !== 'as_expression' && value.type !== 'type_assertion') return value;
    const fixed = constAssertionOperand(value);
    if (!fixed) return assertionType(value);
    value = fixed;
  }
  return null;
}

function assertionType(value: SyntaxNode) {
  const type =
    value.type === 'as_expression' ? value.lastNamedChild : value.firstNamedChild?.firstNamedChild;
  return type?.text ?? null;
}

export function assertedArgument(annotation: string) {
  if (scalarConstraints.has(annotation) || isLiteralParameter(annotation)) return annotation;
  return null;
}

export function argumentEvidence(
  arg: SyntaxNode,
  typeOf: (node: SyntaxNode) => string,
): ArgumentEvidence | null {
  switch (arg.type) {
    case 'spread_element': {
      const operand = arg.namedChildren.find((node) => node.type !== 'comment');
      if (!operand) return { spread: null };
      const value = unwrapTransparentReceiver(operand);
      if (value.type === 'identifier') return { spread: canonicalTypeScriptName(value.text) };
      const items =
        value.type === 'array'
          ? arraySpread(value, 'inline')
          : (constTupleSpread(value) ?? openArraySpread(value));
      return items ?? { spread: null };
    }
    case 'string':
    case 'number':
    case 'true':
    case 'false':
    case 'template_string':
    case 'unary_expression':
      return argumentLiteral(arg);
    case 'binary_expression': {
      if (arg.childForFieldName('operator')?.type !== '+') return null;
      const left = arg.childForFieldName('left');
      const right = arg.childForFieldName('right');
      return primitiveInitializerType(left) === 'string' ||
        primitiveInitializerType(right) === 'string'
        ? 'string'
        : null;
    }
    case 'object':
      return objectEvidence(arg, typeOf);
    case 'arrow_function':
      return arrowEvidence(arg);
    default:
      return null;
  }
}

export function literalValue(spelling: string): string | number | bigint | boolean | undefined {
  if (/^(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')$/u.test(spelling))
    return decodeStringLiteral(spelling) ?? undefined;
  if (spelling === 'true' || spelling === 'false') return spelling === 'true';
  return numericLiteralValue(spelling);
}

/** Canonical spelling keeps equal numeric and escaped string literals
 * comparable, while separating the number, bigint and string domains. */
export function literalResultSpelling(spelling: string) {
  if (spelling.length > 4096) return;
  const value = literalValue(spelling);
  if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) return;
  if (typeof value === 'bigint') return String(value) + 'n';
  return JSON.stringify(value);
}

export function isLiteralParameter(type: string): boolean {
  const annotation = type.trim();
  return annotation === 'null' || literalValue(annotation) !== undefined;
}

export function primitiveAlternatives(spelling: string) {
  const text = withoutTypeComments(spelling).trim();
  if (!text.includes('|') && !text.startsWith('(')) return [text];
  // A primitive union allows initial pipes and arbitrary grouping. Split only
  // at tokens outside literals. Callers check every arm before using the list.
  const parts: string[] = [];
  let start = 0;
  for (const i of syntaxOffsets(text)) {
    const ch = text[i];
    if (ch !== '|' && ch !== '(' && ch !== ')') continue;
    const part = text.slice(start, i).trim();
    if (part) parts.push(part);
    start = i + 1;
  }
  const tail = text.slice(start).trim();
  if (tail || !parts.length) parts.push(tail);
  return parts;
}

/** Before binding, an alias may absorb void through any or unknown. */
export function writtenVoidParameter(type?: string | null): boolean {
  if (type === 'void') return true;
  if (!type?.includes('void')) return false;
  const arms = primitiveAlternatives(type);
  return (
    arms.includes('void') &&
    arms.every(
      (arm) =>
        arm !== 'any' && arm !== 'unknown' && (isTypeKeyword(arm) || isLiteralParameter(arm)),
    )
  );
}

function acceptsArrow(annotation: string, arity: number): boolean | undefined {
  const fn = /^\(([^()]*)\)\s*=>\s*void$/u.exec(annotation);
  if (!fn) return undefined;
  const parameters = fn[1].trim() ? fn[1].split(',') : [];
  if (
    !parameters.every((param) =>
      /^\s*[\w$]+\??\s*:\s*(?:number|string|boolean|unknown|any)\s*$/u.test(param),
    )
  )
    return undefined;
  // Only unannotated arrow parameters have arity-only evidence. A contextual
  // parameter receives the target's optional type, including undefined.
  return arity <= parameters.length;
}

export function objectProperty(field: string) {
  const colon = field.indexOf(':');
  if (colon === -1) return undefined;
  const key = /^(?:readonly\s+)?([\w$]+)(\?)?$/u.exec(field.slice(0, colon).trim());
  if (!key) return undefined;
  const alternatives = field
    .slice(colon + 1)
    .split('|')
    .map((part) => part.trim());
  if (
    !alternatives.every((part) =>
      /^(?:number|string|boolean|unknown|any|undefined|null)$/u.test(part),
    )
  )
    return undefined;
  return { name: key[1], optional: !!key[2], alternatives };
}

function acceptsProperty(
  property: NonNullable<ReturnType<typeof objectProperty>>,
  raw: string | undefined,
  mode: CallNullMode,
  fieldUndefinedType?: () => string | undefined,
): boolean | undefined {
  if (raw === undefined) return property.optional;
  const { alternatives } = property;
  if (alternatives.includes('any') || alternatives.includes('unknown')) return true;
  const value = raw === 'undefined' && fieldUndefinedType ? fieldUndefinedType() : raw;
  if (value === undefined) return undefined;
  if (alternatives.includes(value)) return true;
  if (mode === 'loose' && (value === 'null' || value === 'undefined')) return true;
  return mode === 'strict' && property.optional && value === 'undefined';
}

function acceptsObject(
  annotation: string,
  fieldTypes: [string, string][],
  mode: CallNullMode,
  fieldUndefinedType?: () => string | undefined,
): ArgumentCompatibility {
  if (!annotation.startsWith('{') || !annotation.endsWith('}')) return undefined;
  const members = annotation.slice(1, -1).trim();
  // TypeScript tries subtype matches before assignable matches. A fresh literal
  // with excess fields still fits {} in the second pass.
  if (!members) return fieldTypes.length ? 'assignable' : true;
  const fields = new Map(fieldTypes);
  const accepted = new Set<string>();
  for (const field of members.split(/[;,]/u)) {
    if (!field.trim()) continue;
    const property = objectProperty(field);
    if (!property) return undefined;
    accepted.add(property.name);
    const compatible = acceptsProperty(
      property,
      fields.get(property.name),
      mode,
      fieldUndefinedType,
    );
    if (compatible !== true) return compatible;
  }
  return [...fields.keys()].every((key) => accepted.has(key));
}

/** Return undefined for an annotation outside the forms compared here. */
export function acceptsArgumentEvidence(
  annotation: string,
  type: string,
  evidence?: ArgumentEvidence | null,
  mode: CallNullMode = 'strict',
  fieldUndefinedType?: () => string | undefined,
): ArgumentCompatibility {
  const literal = literalValue(annotation);
  if (literal !== undefined) {
    if (typeof evidence === 'string') return literalValue(evidence) === literal;
    if (type === 'any') return 'assignable';
    // The caller checks every arm, including undefined at optional slots.
    if (type === '' || type.includes('|')) return undefined;
    return false;
  }
  if (typeof evidence !== 'object' || evidence === null || 'spread' in evidence) return undefined;
  if ('parameters' in evidence) return acceptsArrow(annotation, evidence.parameters);
  if ('fields' in evidence)
    return acceptsObject(annotation, evidence.fields, mode, fieldUndefinedType);
  return undefined;
}
