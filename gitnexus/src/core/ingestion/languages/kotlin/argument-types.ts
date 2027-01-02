/**
 * Kotlin call-site argument types for overload narrowing (#4349).
 *
 * Spellings match the parameter side (`extractSimpleTypeName` of the declared
 * type), and `''` marks a type that is unknown. An argument is typed only when
 * its declared type cannot make a different overload apply:
 *   - literals, and calls identified after workspace bindings are available;
 *   - identifiers naming a parameter or local declared with a plain,
 *     non-generic type, or initialized from a literal or a
 *     constructor call;
 *   - inferred locals and unannotated loop or lambda parameters when the
 *     lexical binding supplies a simple type at the call.
 * Preserve nullability on typed variables. An unsupported cast makes the
 * affected uses opaque because a more specific overload may apply.
 */

import type { Range } from 'gitnexus-shared';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import { simpleValue } from './index-values.js';
import { qualifiedKotlinInt } from './identifiers.js';
import { kotlinNominalType } from './nullable-heritage.js';

// Only inferred variables consult the lexical binding. An explicit but
// unusable annotation (e.g. List<T>) must stay unknown even if it hides an Int.
const INFERRED_LOCAL = Symbol('inferred local');
type ArgumentType =
  | string
  | { readonly call: string }
  | { readonly loop: string }
  | { readonly element: string }
  | typeof INFERRED_LOCAL;

/** The suffix records an explicit arity. No suffix allows an implicit `it`. */
export const KOTLIN_LAMBDA = '<lambda>';
export const KOTLIN_UINT_LITERAL = '<UInt literal>';
// A local classifier is visible only after its declaration. Remember whether
// it was in scope at the annotation, even if the argument is used much later.
export const KOTLIN_INT_REFERENCE = '<Int>';
export const KOTLIN_LOCAL_INT = '<local.Int>';

function lambdaType(lambda: SyntaxNode): string {
  const params = lambda.namedChildren.find((node) => node.type === 'lambda_parameters');
  if (!params)
    return lambda.children.some((node) => node.type === '->') ? KOTLIN_LAMBDA + '0' : KOTLIN_LAMBDA;
  // Destructuring and annotated parameters constrain the accepted type.
  // Do not infer their compatibility from just the parameter count.
  if (
    params.namedChildren.some((p) => p.type !== 'variable_declaration' || p.namedChildCount !== 1)
  )
    return '';
  return KOTLIN_LAMBDA + params.namedChildCount;
}

/** Argument types for a call's `value_argument` and trailing lambda nodes. */
export function kotlinArgumentTypes(
  args: readonly SyntaxNode[],
  range: Range,
  calls: Record<string, string[]>,
  bindings: ReadonlyMap<number, string>,
  namedTypes: Record<string, string[]>,
): string[] {
  // A named argument binds by name. A positional spread contributes
  // evidence about the vararg element type, never the array itself.
  const named = args.some(bindsOutOfSlot);
  const types = args.map((arg, index) => {
    const type = argumentType(arg, named);
    if (type === INFERRED_LOCAL) return inferredVariableType(arg, bindings.get(arg.id));
    if (typeof type === 'string') return type;
    if ('element' in type) return '';
    // A call may also initialize a local used here. Keep its original scope
    // and position by referencing the inner call site, never its spelling.
    const sources = (calls[sourceRangeKey(range)] ??= args.map(() => ''));
    if ('loop' in type) {
      sources[index] = 'loop:' + type.loop;
      return inferredVariableType(arg, bindings.get(arg.id));
    }
    sources[index] = type.call;
    return '';
  });
  if (!named) return types;
  namedTypes[sourceRangeKey(range)] = types;
  return args.map(() => '');
}

function bindsOutOfSlot(arg: SyntaxNode): boolean {
  // A spread is a positional spread_expression, even before a trailing lambda.
  return arg.children.some((child) => !child.isNamed && child.type === '=');
}

function argumentType(arg: SyntaxNode, named: boolean): ArgumentType {
  if (arg.type === 'annotated_lambda') {
    const lambda = arg.namedChildren.find((node) => node.type === 'lambda_literal');
    return lambda ? lambdaType(lambda) : '';
  }
  // A named argument starts with its label. Skip comments after the value.
  let value = named ? arg.lastNamedChild : arg.namedChild(0);
  while (named && value?.isExtra) value = value.previousNamedSibling;
  if (arg.type !== 'value_argument' || !value) return '';
  if (value.type === 'spread_expression') return spreadElementType(value);
  return expressionType(value, declaredIdentifierType);
}

const primitiveArray = /^(U?Byte|U?Short|U?Int|U?Long|Float|Double|Char|Boolean)Array$/;

function spreadElementType(spread: SyntaxNode): string {
  const value = spread.namedChildren.find((child) => !child.isExtra);
  if (value?.type !== 'simple_identifier') return '';
  const type = declaredIdentifierType(value);
  if (typeof type === 'object' && 'element' in type) return type.element;
  if (typeof type !== 'string') return '';
  const element = primitiveArray.exec(type)?.[1];
  return element === 'Int' ? 'kotlin.Int' : (element ?? '');
}

function variableAnnotation(node: SyntaxNode | undefined): ArgumentType {
  if (node?.type === 'user_type' && node.namedChild(0)?.text === 'Array') {
    const argument = /^Array\s*<\s*(?:out\s+)?(\w+)\s*>$/.exec(node.text)?.[1];
    if (argument && !isTypeParameter(node, 'Array'))
      return { element: variableArgumentType(node, argument) };
  }
  return variableTypeSpelling(node);
}

// Initializers get no resolver: looking up a local while inferring that
// local's type could walk back into the same declaration.
function expressionType(
  value: SyntaxNode,
  resolveIdentifier?: typeof declaredIdentifierType,
): ArgumentType {
  while (value.type === 'parenthesized_expression') {
    const inner = value.namedChildren.find((child) => !child.isExtra);
    if (!inner) return '';
    value = inner;
  }
  if (value.type === 'lambda_literal' && resolveIdentifier) return lambdaType(value);
  if (value.type === 'simple_identifier') return resolveIdentifier?.(value) ?? '';
  if (value.type === 'additive_expression' || value.type === 'multiplicative_expression')
    return integerExpressionType(value, resolveIdentifier);
  if (value.type !== 'call_expression') {
    const type = simpleValue(value);
    // Only a direct literal can take ULong from the parameter. A local
    // initialized with that literal has already acquired its own width.
    return type === 'UInt' && resolveIdentifier ? KOTLIN_UINT_LITERAL : (type ?? '');
  }
  const callee = value.namedChild(0);
  if (callee?.type !== 'simple_identifier') return '';
  return { call: sourceRangeKey(syntheticCapture('@reference.call.free', value, '').range) };
}

// Built-in integer arithmetic cannot produce a function value. Do not
// infer from the operator alone because user-defined operators can.
function integerExpressionType(
  expression: SyntaxNode,
  resolveIdentifier?: typeof declaredIdentifierType,
): string {
  const pending = [expression];
  let hasLong = false;
  let hasVariable = false;
  let hasReference = false;
  while (pending.length) {
    const value = pending.pop();
    if (!value || value.isExtra) continue;
    if (
      value.type === 'additive_expression' ||
      value.type === 'multiplicative_expression' ||
      value.type === 'parenthesized_expression'
    ) {
      pending.push(...value.namedChildren);
      continue;
    }
    const type =
      value.type === 'simple_identifier' ? resolveIdentifier?.(value) : simpleValue(value);
    switch (type) {
      case 'Int':
        break;
      case 'Long':
        hasLong = true;
        break;
      case 'kotlin.Int':
        hasVariable = true;
        break;
      case KOTLIN_INT_REFERENCE:
        hasReference = true;
        break;
      default:
        return '';
    }
  }
  if (hasLong) return 'Long';
  if (hasReference) return KOTLIN_INT_REFERENCE;
  // The compiler accepts 1 + 2 in a Long context, but rejects n + 2 for
  // an Int variable n. Preserve that distinction through overload ranking.
  return hasVariable ? 'kotlin.Int' : 'Int';
}

export function isUppercaseName(text: string): boolean {
  return /^[\p{Lu}\p{Lt}]/u.test(text);
}

// A type parameter can shadow a class or even a built-in like Int. Check
// the declaration's scope, since an inner call may introduce other names.
function isTypeParameter(name: SyntaxNode, spelling: string): boolean {
  for (let scope = name.parent; scope; scope = scope.parent) {
    if (scope.type !== 'function_declaration' && scope.type !== 'class_declaration') continue;
    const params = scope.namedChildren.find((child) => child.type === 'type_parameters');
    if (
      params?.namedChildren.some(
        (param) =>
          param.namedChildren.find((child) => child.type === 'type_identifier')?.text === spelling,
      )
    )
      return true;
  }
  return false;
}

function inferredVariableType(arg: SyntaxNode, type: string | undefined): string {
  if (!type || !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(type)) return '';
  return variableArgumentType(arg, type);
}

const localIntegers: TreeCache<number> = new WeakMap();

function hasLocalInt(node: SyntaxNode): boolean {
  for (let block = node.parent; block; block = block.parent) {
    if (block.type === 'class_declaration') return false;
    if (block.type !== 'statements') continue;
    const start = cached(localIntegers, block, () => {
      const declaration = block.namedChildren.find(
        (child) =>
          child.type === 'class_declaration' &&
          child.namedChildren.find((part) => part.type === 'type_identifier')?.text === 'Int',
      );
      return declaration?.startIndex ?? Infinity;
    });
    if (start <= node.startIndex) return true;
  }
  return false;
}

function variableArgumentType(node: SyntaxNode, type: string): string {
  if (isTypeParameter(node, type)) return '';
  if (type !== 'Int') return type;
  return hasLocalInt(node) ? KOTLIN_LOCAL_INT : KOTLIN_INT_REFERENCE;
}

// Backtick identifiers may contain spaces. Drop trivia only outside them.
function typeTextWithoutTrivia(text: string): string {
  let spelling = '';
  let escaped = false;
  for (const char of text) {
    if (char === '`') {
      escaped = !escaped;
      spelling += char;
      continue;
    }
    if (!escaped && /\s/.test(char)) continue;
    spelling += char;
  }
  return spelling;
}

function variableTypeSpelling(typeNode: SyntaxNode | undefined): string {
  if (typeNode?.type === 'nullable_type') {
    const inner = typeChild(typeNode);
    const type = inner && variableTypeSpelling(inner);
    if (!type) return '';
    return (type === KOTLIN_INT_REFERENCE ? 'Int' : type) + '?';
  }
  if (typeNode?.type !== 'user_type') return '';
  if (typeNode.namedChildCount !== 1) {
    // Comments are trivia too. `withoutTypeComments` leaves backtick spans intact.
    const spelling = withoutTypeComments(typeNode.text);
    const qualified = qualifiedKotlinInt(spelling);
    if (qualified) return qualified;
    const nominal = kotlinNominalType(typeTextWithoutTrivia(spelling));
    return nominal && !nominal.includes('<') ? nominal : '';
  }
  const name = typeNode.namedChild(0);
  return name?.type === 'type_identifier' ? variableArgumentType(name, name.text) : '';
}

const TYPE_NODES: ReadonlySet<string> = new Set([
  'user_type',
  'nullable_type',
  'function_type',
  'parenthesized_type',
]);

export function typeChild(node: SyntaxNode): SyntaxNode | undefined {
  return (
    node.namedChildren.find((child) => child !== null && TYPE_NODES.has(child.type)) ?? undefined
  );
}

const STOP_TYPES: ReadonlySet<string> = new Set([
  'class_body',
  'class_declaration',
  'object_declaration',
  'companion_object',
  'source_file',
  'anonymous_initializer',
]);

/**
 * Resolve an identifier argument to the type of the parameter or local it
 * names, walking outward through enclosing scopes. Stops at the enclosing
 * class or file: properties can be overridden or reassigned from elsewhere.
 */
function declaredIdentifierType(identifier: SyntaxNode): ArgumentType {
  const binding = identifierBinding(identifier);
  return binding ? argumentAtUse(binding.scope, identifier, binding.declared) : '';
}

/** The type a cast gives its operand. `as?` adds the null of a failed cast. */
export function kotlinCastType(node: SyntaxNode): { node: SyntaxNode; text: string } | undefined {
  if (node.type !== 'as_expression') return undefined;
  const type = node.namedChildren.filter((child) => !child.isExtra)[1];
  if (type?.type !== 'user_type' && type?.type !== 'nullable_type') return undefined;
  const safe = node.children.some((child) => child.type === 'as?');
  return { node: type, text: safe && !type.text.endsWith('?') ? type.text + '?' : type.text };
}

/** The type of a cast that is a variable's whole value, `val d = (x as? Dog)`. */
export function kotlinCastValueType(value: SyntaxNode | undefined) {
  while (value?.type === 'parenthesized_expression')
    value = value.namedChildren.find((child) => !child.isExtra);
  return value && kotlinCastType(value);
}

/** A plain member call can use the same non-null proof as an argument. */
export function isKotlinCheckedReceiver(receiver: SyntaxNode | undefined): boolean {
  if (receiver?.type !== 'simple_identifier') return false;
  const binding = identifierBinding(receiver);
  if (!binding) return false;
  const declared = safeCastLocal(binding.scope, receiver.text) ?? binding.declared;
  if (typeof declared !== 'string' || !declared.endsWith('?')) return false;
  const type = argumentAtUse(binding.scope, receiver, declared);
  return typeof type === 'string' && type !== '' && !type.endsWith('?');
}

// The initializer makes this local nullable, although no type is written on it.
function safeCastLocal(scope: SyntaxNode, name: string): string | undefined {
  return scope.type === 'statements' ? blockLocals(scope).get(name)?.cast : undefined;
}

function identifierBinding(
  identifier: SyntaxNode,
): { scope: SyntaxNode; declared: ArgumentType } | undefined {
  const name = identifier.text;
  let child: SyntaxNode = identifier;
  for (let node = identifier.parent; node !== null; child = node, node = node.parent) {
    if (STOP_TYPES.has(node.type)) return;
    const declared = declaredIn(node, child, name, identifier.startIndex);
    if (declared !== undefined) return { scope: node, declared };
    // A member function cannot see the locals of anything around it; a local
    // function (declared in a block) and a lambda can.
    if (node.type === 'function_declaration' && node.parent?.type !== 'statements') return;
  }
}

function declaredIn(
  node: SyntaxNode,
  use: SyntaxNode,
  name: string,
  at: number,
): ArgumentType | undefined {
  switch (node.type) {
    case 'function_declaration':
    case 'anonymous_function':
      return parameterType(node, name);
    case 'secondary_constructor':
      return parameterType(node, name) ?? '';
    case 'lambda_literal':
      return lambdaParameterType(node, name);
    case 'statements': {
      const local = blockLocals(node).get(name);
      return local !== undefined && local.end <= at ? local.type : undefined;
    }
    case 'for_statement':
      return use.type === 'control_structure_body' ? loopVariableType(node, name) : undefined;
    case 'when_expression':
      return use.type === 'when_entry' ? whenSubjectType(node, name) : undefined;
    case 'catch_block': {
      if (use.type !== 'statements') return undefined;
      const caught = node.namedChildren.find((c) => c?.type === 'simple_identifier');
      return caught?.text === name ? variableTypeSpelling(typeChild(node)) : undefined;
    }
    default:
      return undefined;
  }
}

function loopVariableType(loop: SyntaxNode, name: string): ArgumentType | undefined {
  const pattern = loop.namedChildren.find((c) => c?.type === 'multi_variable_declaration');
  if (pattern) return componentNames(pattern).includes(name) ? '' : undefined;
  const variable = loop.namedChildren.find((c) => c?.type === 'variable_declaration');
  if (!variable || variableName(variable) !== name) return undefined;
  const type = typeChild(variable);
  return type
    ? variableTypeSpelling(type)
    : { loop: `${loop.startPosition.row + 1}:${loop.startPosition.column}` };
}

function whenSubjectType(expression: SyntaxNode, name: string): ArgumentType | undefined {
  const subject = expression.namedChildren.find((c) => c?.type === 'when_subject');
  const variable = subject?.namedChildren.find((c) => c?.type === 'variable_declaration');
  if (!subject || !variable || variableName(variable) !== name) return undefined;
  // An 'is' branch can narrow the subject below its initial type.
  if (expression.descendantsOfType('type_test').length) return '';
  return localType(subject, variable);
}

function parameterType(fn: SyntaxNode, name: string): ArgumentType | undefined {
  const params = fn.namedChildren.find((c) => c?.type === 'function_value_parameters');
  for (const param of params?.namedChildren ?? []) {
    if (param?.type !== 'parameter') continue;
    if (variableName(param) !== name) continue;
    // The annotation on a vararg describes each element. Reading the
    // parameter inside the function produces the entire array.
    let modifiers = param.previousNamedSibling;
    while (modifiers?.isExtra) modifiers = modifiers.previousNamedSibling;
    if (
      modifiers?.type === 'parameter_modifiers' &&
      modifiers.namedChildren.some((m) => m?.text === 'vararg')
    )
      return { element: variableTypeSpelling(typeChild(param)) };
    return variableAnnotation(typeChild(param));
  }
  return undefined;
}

function lambdaParameterType(lambda: SyntaxNode, name: string): ArgumentType | undefined {
  const params = lambda.namedChildren.find((c) => c?.type === 'lambda_parameters');
  if (!params && name === 'it') return INFERRED_LOCAL;
  for (const param of params?.namedChildren ?? []) {
    if (param?.type === 'variable_declaration' && variableName(param) === name) {
      const type = typeChild(param);
      if (!type && params?.namedChildCount === 1) return INFERRED_LOCAL;
      return variableTypeSpelling(type);
    }
    // A destructured `(a, b) ->` binds names whose types are not declared here.
    if (param?.type === 'multi_variable_declaration' && componentNames(param).includes(name))
      return '';
  }
  return undefined;
}

function variableName(variable: SyntaxNode): string | undefined {
  return variable.namedChildren.find((c) => c?.type === 'simple_identifier')?.text;
}

/** A destructured component shadows an outer binding without supplying a type. */
function componentNames(pattern: SyntaxNode): string[] {
  const names: string[] = [];
  for (const child of pattern.namedChildren) {
    if (child?.type !== 'variable_declaration') continue;
    const name = variableName(child);
    if (name && name !== '_') names.push(name);
  }
  return names;
}

interface BlockLocal {
  /** Offset where the declaration ends; the local is visible after it. */
  readonly end: number;
  readonly type: ArgumentType;
  /** The type of a cast that initializes the local. */
  readonly cast?: string;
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

const blockLocalsByTree: TreeCache<ReadonlyMap<string, BlockLocal>> = new WeakMap();

function blockLocals(block: SyntaxNode): ReadonlyMap<string, BlockLocal> {
  return cached(blockLocalsByTree, block, () => {
    const locals = new Map<string, BlockLocal>();
    for (const statement of block.namedChildren) {
      if (statement?.type !== 'property_declaration') continue;
      const variable = statement.namedChildren.find(
        (c) => c?.type === 'variable_declaration' || c?.type === 'multi_variable_declaration',
      );
      if (!variable) continue;
      const multi = variable.type === 'multi_variable_declaration';
      const names = multi ? componentNames(variable) : [variableName(variable)];
      for (const name of names) {
        if (name === undefined || locals.has(name)) continue;
        const type = multi ? '' : localType(statement, variable);
        const cast =
          type === INFERRED_LOCAL && !multi
            ? kotlinCastValueType(statement.namedChildren.at(-1))?.text
            : undefined;
        locals.set(name, { end: statement.endIndex, type, cast });
      }
    }
    return locals;
  });
}

function localType(statement: SyntaxNode, variable: SyntaxNode): ArgumentType {
  const declared = typeChild(variable);
  if (declared !== undefined) return variableAnnotation(declared);
  // `val b = ListB()` / `val s = "x"`; anything else needs inference.
  const value = statement.namedChildren.find(
    (c) => c !== null && c.id !== variable.id && c.type !== 'binding_pattern_kind',
  );
  const type = value === undefined ? '' : expressionType(value);
  if (type === '' && statement.type === 'property_declaration') return INFERRED_LOCAL;
  return type === 'Int' ? 'kotlin.Int' : type;
}

interface SmartCast {
  readonly start: number;
  readonly end: number;
  /** A null check removes the nullable suffix. An empty type is opaque. */
  readonly type?: string;
}

const smartCastsByTree: TreeCache<ReadonlyMap<string, readonly SmartCast[]>> = new WeakMap();

function argumentAtUse(
  scope: SyntaxNode,
  identifier: SyntaxNode,
  declared: ArgumentType,
): ArgumentType {
  if (declared === '') return '';
  const at = identifier.startIndex;
  const ranges = smartCastNames(scope).get(identifier.text);
  const cast = ranges?.find((c) => c.start <= at && at < c.end);
  if (!cast) return declared;
  if (cast.type !== undefined) return cast.type;
  if (typeof declared !== 'string' || !declared.endsWith('?')) return declared;
  return variableArgumentType(identifier, declared.slice(0, -1));
}

// A checked cast that completes in this block refines the operand. A safe
// cast can yield null and leaves the operand's declared type in force.
function checkedCast(test: SyntaxNode): SmartCast | undefined {
  if (!test.children.some((child) => child.type === 'as')) return;
  const statement = test.parent?.type === 'property_declaration' ? test.parent : test;
  const block = statement.parent;
  if (block?.type !== 'statements') return;
  return {
    start: statement.endIndex,
    end: block.endIndex,
    type: variableTypeSpelling(typeChild(test)),
  };
}

function castRange(branch: SyntaxNode, negative: boolean, type?: string): SmartCast | undefined {
  const [then, otherwise] = branch.namedChildren.filter((c) => c.type === 'control_structure_body');
  const body = negative ? otherwise : then;
  if (body) return { start: body.startIndex, end: body.endIndex, type };
  // A direct negative guard leaves the rest of this block narrowed.
  const block = branch.parent;
  if (block?.type === 'statements' && then?.firstNamedChild?.type === 'jump_expression')
    return { start: branch.endIndex, end: block.endIndex, type };
}

function conditionalCasts(test: SyntaxNode): SmartCast[] {
  const nullTest = test.type === 'equality_expression';
  const type = nullTest ? undefined : variableTypeSpelling(typeChild(test));
  const negative = nullTest
    ? test.children.some((c) => c.type === '==' || c.type === '===')
    : test.children.some((c) => c.type === '!');
  // Only a true conjunction or a false disjunction guarantees the test.
  // The same fact holds on the right side of each short-circuit operator.
  const operator = negative ? 'disjunction_expression' : 'conjunction_expression';
  let parent = test.parent;
  let end = test.endIndex;
  while (parent?.type === 'parenthesized_expression' || parent?.type === operator) {
    end = parent.endIndex;
    parent = parent.parent;
  }
  const ranges: SmartCast[] = [];
  if (parent?.type === 'if_expression') {
    const range = castRange(parent, negative, type);
    if (range) ranges.push(range);
  }
  if (end > test.endIndex) ranges.push({ start: test.endIndex, end, type });
  return ranges;
}

function smartCastRanges(test: SyntaxNode): readonly SmartCast[] {
  if (test.type === 'when_expression') {
    // The subject can have a different type in each entry.
    return [{ start: test.startIndex, end: test.endIndex, type: '' }];
  }
  if (test.type !== 'as_expression') return conditionalCasts(test);
  const cast = checkedCast(test);
  return cast ? [cast] : [];
}

// A nested test can narrow an outer variable, unless a declaration between
// the test and the variable's scope owns that particular use of the name.
function recordSmartCast(
  scope: SyntaxNode,
  operand: SyntaxNode | null | undefined,
  test: SyntaxNode,
  names: Map<string, SmartCast[]>,
  writes: Map<string, number>,
): void {
  if (operand?.type !== 'simple_identifier') return;
  let child = operand;
  for (let node = operand.parent; node && node.id !== scope.id; child = node, node = node.parent) {
    if (declaredIn(node, child, operand.text, operand.startIndex) !== undefined) return;
  }
  if (isWrite(test)) {
    // The right-hand side can still read the narrowed value.
    writes.set(operand.text, test.endIndex);
    return;
  }
  const end = writes.get(operand.text);
  const ranges = names.get(operand.text) ?? [];
  for (const range of smartCastRanges(test)) {
    ranges.push(end !== undefined && end < range.end ? { ...range, end } : range);
  }
  names.set(operand.text, ranges);
}

function isWrite(node: SyntaxNode): boolean {
  return (
    node.type === 'assignment' ||
    node.type === 'prefix_expression' ||
    node.type === 'postfix_expression'
  );
}

function castOperand(node: SyntaxNode): SyntaxNode | null | undefined {
  if (node.type === 'assignment') {
    const left = node.firstNamedChild;
    // The vendored grammar wraps a plain name in directly_assignable_expression.
    // Preserve a bare identifier too. Never unwrap a field or index write.
    if (left?.type !== 'directly_assignable_expression') return left;
    return left.namedChildCount === 1 ? left.firstNamedChild : undefined;
  }
  if (isWrite(node) && !node.children.some((c) => c.type === '++' || c.type === '--')) return;
  if (node.type === 'when_expression') {
    if (!node.descendantsOfType('type_test').length) return;
    const subject = node.namedChildren.find((c) => c.type === 'when_subject');
    return subject?.namedChildren.at(-1);
  }
  if (node.type === 'equality_expression') {
    const [left, right] = node.namedChildren;
    if (left?.type === 'null_literal') return right;
    if (right?.type !== 'null_literal') return;
  }
  return node.namedChild(0);
}

function smartCastNames(scope: SyntaxNode) {
  return cached(smartCastsByTree, scope, () => {
    const names = new Map<string, SmartCast[]>();
    const writes = new Map<string, number>();
    // Scan backwards so the next write bounds each refinement, including
    // negative guards. More recent and nested casts are tried first.
    const events = scope.descendantsOfType([
      'check_expression',
      'equality_expression',
      'as_expression',
      'when_expression',
      'assignment',
      'prefix_expression',
      'postfix_expression',
    ]);
    for (const node of events.reverse()) {
      if (node) recordSmartCast(scope, castOperand(node), node, names, writes);
    }
    return names;
  });
}
