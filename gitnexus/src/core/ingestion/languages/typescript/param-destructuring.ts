/** Object binding patterns in formal parameters, shared by the two ECMAScript grammars. */
import type { Capture, CaptureMatch } from 'gitnexus-shared';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalTypeScriptName, literalMethodName } from './identifiers.js';
import { recordParamGuards, type ParamAccessGuard } from './module-kind.js';
import { reducesToContainedType } from './interpret.js';

const MAX_DESTRUCTURE_DEPTH = 6;
export const JS_IDENT_PART = String.raw`[$_\p{ID_Start}][$\p{ID_Continue}\u200C\u200D]*`;
const SIMPLE_IDENT_RE = new RegExp(`^${JS_IDENT_PART}$`, 'u');
const DOTTED_IDENT_RE = new RegExp(String.raw`^${JS_IDENT_PART}(?:\.${JS_IDENT_PART})*$`, 'u');
const UNINFORMATIVE_TYPES = new Set([
  'any',
  'unknown',
  'object',
  'Object',
  'never',
  'void',
  'null',
  'undefined',
]);
const BINDING_IDENTIFIERS = new Set(['identifier', 'shorthand_property_identifier_pattern']);

export interface DestructuredParamField {
  readonly path: readonly string[];
  /** A default acts on undefined at this step only. It never removes null. */
  readonly defaults: readonly (SyntaxNode | null)[];
  readonly localNode: SyntaxNode;
  readonly localName: string;
}

function propertyKey(node: SyntaxNode | null): string | undefined {
  if (!node) return undefined;
  const name =
    node.type === 'property_identifier' || BINDING_IDENTIFIERS.has(node.type)
      ? canonicalTypeScriptName(node.text)
      : literalMethodName(node);
  // Dots in a literal key would be interpreted as separate path segments.
  return name && SIMPLE_IDENT_RE.test(name) ? name : undefined;
}

function patternProperty(node: SyntaxNode) {
  const pair = node.type === 'pair_pattern';
  const binding = pair ? node.childForFieldName('value') : node;
  const target = binding?.childForFieldName('left') ?? binding;
  const key = propertyKey(pair ? node.childForFieldName('key') : target);
  if (!target || !binding || !key) return undefined;
  return { key, target, initializer: binding.childForFieldName('right') };
}

export function collectObjectPatternFields(pattern: SyntaxNode): DestructuredParamField[] {
  const fields: DestructuredParamField[] = [];
  function visit(
    node: SyntaxNode,
    path: readonly string[],
    defaults: readonly (SyntaxNode | null)[],
  ) {
    if (path.length >= MAX_DESTRUCTURE_DEPTH) return;
    for (const child of node.namedChildren) {
      const prop = child && patternProperty(child);
      if (!prop) continue;
      const nextPath = [...path, prop.key];
      const nextDefaults = [...defaults, prop.initializer];
      if (prop.target.type === 'object_pattern') {
        visit(prop.target, nextPath, nextDefaults);
      } else if (BINDING_IDENTIFIERS.has(prop.target.type)) {
        fields.push({
          path: nextPath,
          defaults: nextDefaults,
          localNode: prop.target,
          localName: canonicalTypeScriptName(prop.target.text),
        });
      }
    }
  }
  if (pattern.type === 'object_pattern') visit(pattern, [], []);
  return fields;
}

export function newExprConstructorName(node: SyntaxNode | null | undefined): string | undefined {
  let current = node;
  while (current?.type === 'parenthesized_expression') {
    current = current.namedChildren.find((child) => child && !child.isExtra) ?? null;
  }
  if (current?.type !== 'new_expression') return undefined;
  const ctor = current.childForFieldName('constructor');
  if (!ctor) return undefined;
  const parts: string[] = [];
  let head: SyntaxNode | null = ctor;
  while (head?.type === 'member_expression') {
    const key = propertyKey(head.childForFieldName('property'));
    if (!key) return undefined;
    parts.push(key);
    head = head.childForFieldName('object');
  }
  if (head?.type !== 'identifier' && head?.type !== 'type_identifier') return undefined;
  parts.push(canonicalTypeScriptName(head.text));
  parts.reverse();
  return parts.join('.');
}

/** These initializers supply a defined object even when the incoming value is undefined. */
export function providesObjectDefault(value: SyntaxNode | null): boolean {
  return value?.type === 'object' || newExprConstructorName(value) !== undefined;
}

/** Remove undefined only when a default supplies the value. Preserve nullable leaf types
 * for the resolver to check at each dereference. A nullable intermediate cannot be destructured. */
export function normalizeDestructureParamType(
  raw: string,
  defaulted = false,
  leaf = false,
): string | null {
  let type = raw.trim();
  if (type.startsWith('!')) type = type.slice(1).trim();
  if (type.startsWith('(') && type.endsWith(')')) type = type.slice(1, -1).trim();
  const nullablePrefix = type.startsWith('?');
  const alternatives = new Set(
    (nullablePrefix ? type.slice(1) : type).split('|').map((arm) => arm.trim()),
  );
  const hasNull = alternatives.delete('null');
  const hasUndefined = alternatives.delete('undefined');
  if (alternatives.size !== 1) return null;
  const [member] = alternatives;
  const candidate = /^Readonly<([^<>]+)>$/.exec(member)?.[1].trim() ?? member;
  if (
    !DOTTED_IDENT_RE.test(candidate) ||
    UNINFORMATIVE_TYPES.has(candidate) ||
    reducesToContainedType(candidate)
  )
    return null;
  const nullish = [];
  if (nullablePrefix || hasNull) nullish.push('null');
  if (!defaulted && hasUndefined) nullish.push('undefined');
  if (!leaf && nullish.length) return null;
  return [candidate, ...nullish].join(' | ');
}

export function emitDirectParamBinding(
  local: string,
  type: string,
  anchor: SyntaxNode,
  out: CaptureMatch[],
  constructor = false,
): void {
  const match: Record<string, Capture> = {
    '@type-binding.name': syntheticCapture('@type-binding.name', anchor, local),
    '@type-binding.type': syntheticCapture('@type-binding.type', anchor, type),
    '@type-binding.parameter': syntheticCapture('@type-binding.parameter', anchor, '1'),
  };
  if (constructor)
    match['@type-binding.constructor'] = syntheticCapture(
      '@type-binding.constructor',
      anchor,
      type,
    );
  out.push(match);
}

interface FieldType {
  readonly name: string;
  /** Number of consumed properties. Zero denotes the parameter itself. */
  readonly consumed: number;
  readonly anchor: SyntaxNode;
  readonly inferred?: boolean;
}

export type EmitParamField = (field: DestructuredParamField, type: FieldType) => void;

export function createParamFieldEmitter(out: CaptureMatch[]): EmitParamField {
  const carriers = new Map<string, string>();
  return (field, type) => {
    if (type.consumed === field.path.length) {
      emitDirectParamBinding(field.localName, type.name, field.localNode, out, type.inferred);
      return;
    }
    const key = `${type.anchor.id}:${field.path.slice(0, type.consumed).join('.')}`;
    let carrier = carriers.get(key);
    if (!carrier) {
      // A colon cannot occur in a source identifier, even via a Unicode escape.
      carrier = `__destruct_param_:${carriers.size}`;
      carriers.set(key, carrier);
      emitDirectParamBinding(carrier, type.name, type.anchor, out, type.inferred);
    }
    const path = [carrier, ...field.path.slice(type.consumed)].join('.');
    const anchor = field.localNode;
    out.push({
      '@type-binding.name': syntheticCapture('@type-binding.name', anchor, field.localName),
      '@type-binding.type': syntheticCapture('@type-binding.type', anchor, path),
      '@type-binding.destructured': syntheticCapture(
        '@type-binding.destructured',
        anchor,
        field.localName,
      ),
      '@type-binding.parameter': syntheticCapture('@type-binding.parameter', anchor, '1'),
    });
  };
}

function objectPattern(param: SyntaxNode): SyntaxNode | null {
  const pattern = param.childForFieldName('pattern') ?? param.childForFieldName('left') ?? param;
  return pattern.type === 'object_pattern' ? pattern : null;
}

/** Names bound by `...rest` elements of an object pattern, nested object patterns included. */
function collectRestBinders(pattern: SyntaxNode, depth = 0): string[] {
  if (depth >= MAX_DESTRUCTURE_DEPTH) return [];
  const names: string[] = [];
  for (const child of pattern.namedChildren) {
    if (child?.type === 'rest_pattern') {
      const binder = child.firstNamedChild;
      if (binder && BINDING_IDENTIFIERS.has(binder.type))
        names.push(canonicalTypeScriptName(binder.text));
      continue;
    }
    const target = child && patternProperty(child)?.target;
    if (target?.type === 'object_pattern') names.push(...collectRestBinders(target, depth + 1));
  }
  return names;
}

/** Preserve the local binder, a `...rest` binder included, even when no receiver type can be proved. */
export function captureDestructuredParamNames(
  fn: SyntaxNode,
  match: Record<string, Capture>,
): void {
  const names: string[] = [];
  for (const param of fn.childForFieldName('parameters')?.namedChildren ?? []) {
    const pattern = param && objectPattern(param);
    if (pattern) {
      for (const field of collectObjectPatternFields(pattern)) names.push(field.localName);
      names.push(...collectRestBinders(pattern));
    }
  }
  if (names.length)
    match['@scope.lexical-names'] = syntheticCapture(
      '@scope.lexical-names',
      fn,
      JSON.stringify(names),
    );
}

function inlineProperty(node: SyntaxNode, key: string) {
  return node.namedChildren.find(
    (member) =>
      member?.type === 'property_signature' &&
      propertyKey(member.childForFieldName('name')) === key,
  );
}

function declaredFieldAnnotation(
  field: DestructuredParamField,
  annotation: SyntaxNode,
  defaulted: boolean,
) {
  let node: SyntaxNode | null = annotation;
  let consumed = 0;
  let optional = false;
  // The last member consumed decides; without one the caller's value stands.
  let leafDefaulted = defaulted;
  while (node?.type === 'object_type' && consumed < field.path.length) {
    const member = inlineProperty(node, field.path[consumed]);
    if (!member) return undefined;
    leafDefaulted = providesObjectDefault(field.defaults[consumed]);
    optional = member.children.some((child) => child?.type === '?') && !leafDefaulted;
    node = member.childForFieldName('type')?.lastNamedChild ?? null;
    consumed++;
    if (optional && consumed < field.path.length) return undefined;
  }
  return node ? { node, consumed, optional, leafDefaulted } : undefined;
}

function declaredFieldType(
  field: DestructuredParamField,
  annotation: SyntaxNode,
  defaulted: boolean,
): FieldType | undefined {
  const evidence = declaredFieldAnnotation(field, annotation, defaulted);
  if (!evidence) return;
  const { node, consumed, optional, leafDefaulted } = evidence;
  const spelling = optional ? node.text + ' | undefined' : node.text;
  const name = normalizeDestructureParamType(
    spelling,
    leafDefaulted,
    consumed === field.path.length,
  );
  return name ? { name, consumed, anchor: node } : undefined;
}

/** Count commas in the binding pattern, including elisions. A spread
 * or optional slot cannot prove a single definite element type. */
function* tupleParameterElements(pattern: SyntaxNode, tuple: SyntaxNode) {
  if (tuple.type !== 'tuple_type') return;
  const elements = tuple.namedChildren.filter((item) => item.type !== 'comment');
  let index = 0;
  for (const child of pattern.children) {
    if (child.type === ',') index++;
    if (child.type !== 'identifier') continue;
    const element = elements[index];
    if (!element || element.type === 'rest_type') return;
    if (element.type === 'optional_type' || element.type === 'optional_parameter') continue;
    const type =
      element.type === 'required_parameter'
        ? element.childForFieldName('type')?.lastNamedChild
        : element;
    if (type) yield { local: child, type };
  }
}

/** Keep the declared syntax for assignment narrowing. Never use the name
 * on the source side of a renamed binding as the local parameter. */
export function* typedParameterElements(parameter: SyntaxNode) {
  const pattern = parameter.childForFieldName('pattern');
  const type = parameter.childForFieldName('type')?.lastNamedChild;
  if (!pattern || !type) return;
  if (pattern.type === 'identifier') yield { local: pattern, type };
  if (pattern.type === 'array_pattern') yield* tupleParameterElements(pattern, type);
  if (pattern.type !== 'object_pattern') return;
  for (const field of collectObjectPatternFields(pattern)) {
    const fact = declaredFieldAnnotation(field, type, false);
    if (fact && !fact.optional && fact.consumed === field.path.length)
      yield { local: field.localNode, type: fact.node };
  }
}

/** `undefined`, `void 0` and parenthesised forms: a value that takes the binding default. */
function isUndefinedValue(node: SyntaxNode | null): boolean {
  if (node?.type === 'parenthesized_expression') return isUndefinedValue(node.namedChild(0));
  if (node?.type === 'undefined') return true;
  return node?.type === 'unary_expression' && node.childForFieldName('operator')?.type === 'void';
}

/**
 * A missing property, or one written as `undefined`, takes its binding default.
 * An unknown overwrite cannot.
 */
function objectLiteralValue(object: SyntaxNode, key: string): SyntaxNode | 'unknown' | null {
  const members = [...object.namedChildren];
  members.reverse();
  for (const member of members) {
    if (!member || member.isExtra) continue;
    if (member.type !== 'pair') return 'unknown';
    const name = propertyKey(member.childForFieldName('key'));
    if (!name) return 'unknown';
    if (name !== key) continue;
    const value = member.childForFieldName('value');
    return isUndefinedValue(value) ? null : value;
  }
  return null;
}

function inferredFieldType(
  field: DestructuredParamField,
  outer: SyntaxNode | null,
): FieldType | undefined {
  let value = outer;
  for (let consumed = 0; consumed <= field.path.length; consumed++) {
    const name = newExprConstructorName(value);
    if (value && name) return { name, consumed, anchor: value, inferred: true };
    if (consumed === field.path.length || (value && value.type !== 'object')) return undefined;
    const key = field.path[consumed];
    const property = value === null ? null : objectLiteralValue(value, key);
    if (property === 'unknown') return undefined;
    value = property ?? field.defaults[consumed] ?? null;
  }
  return undefined;
}

function emitDestructuredParams(param: SyntaxNode, out: CaptureMatch[]): void {
  for (const { local, type } of typedParameterElements(param)) {
    const name = normalizeDestructureParamType(type.text, false, true);
    if (name) emitDirectParamBinding(canonicalTypeScriptName(local.text), name, local, out);
  }
}

export function synthesizeTsDestructuredParamBindings(root: SyntaxNode, out: CaptureMatch[]): void {
  const emit = createParamFieldEmitter(out);
  for (const param of root.descendantsOfType('required_parameter')) {
    if (param.childForFieldName('pattern')?.type === 'array_pattern') {
      emitDestructuredParams(param, out);
      continue;
    }
    const pattern = objectPattern(param);
    if (!pattern) continue;
    const type = param.childForFieldName('type')?.lastNamedChild;
    const value = param.childForFieldName('value');
    for (const field of collectObjectPatternFields(pattern)) {
      const evidence = type
        ? declaredFieldType(field, type, providesObjectDefault(value))
        : inferredFieldType(field, value);
      if (evidence) emit(field, evidence);
    }
  }
}

function emitJsDefault(param: SyntaxNode, emit: EmitParamField): void {
  const pattern = objectPattern(param);
  if (!pattern) return;
  for (const field of collectObjectPatternFields(pattern)) {
    const inferred = inferredFieldType(field, param.childForFieldName('right'));
    if (inferred) emit(field, inferred);
  }
}

export function synthesizeJsDestructuredParamDefaults(
  root: SyntaxNode,
  documented: ReadonlySet<number>,
  emit: EmitParamField,
): void {
  for (const params of root.descendantsOfType('formal_parameters')) {
    for (const param of params.namedChildren) {
      if (param && !documented.has(param.id)) emitJsDefault(param, emit);
    }
  }
}

/** A nullable parameter field may be dereferenced at an optional access or after an explicit guard. */
export function recordParamAccessGuards(
  root: SyntaxNode,
  filePath: string,
  matches: readonly CaptureMatch[],
): void {
  if (!matches.some((match) => match['@scope.lexical-names'])) return;
  const safe: Record<string, ParamAccessGuard> = {};
  for (const access of root.descendantsOfType('member_expression')) {
    const optional =
      access.children.some((c) => c?.type === 'optional_chain') ||
      access.childForFieldName('object')?.type === 'non_null_expression';
    const guard = optional || guardedAccess(access);
    if (guard) safe[`${access.startPosition.row + 1}:${access.startPosition.column}`] = guard;
  }
  const defaults = parameterDefaultSteps(root);
  if (Object.keys(safe).length || Object.keys(defaults).length)
    recordParamGuards(filePath, safe, defaults);
}

/** Direct control-flow evidence for the particular local at this access. */
function nullishGuard(
  test: SyntaxNode | null,
  local: string,
  branch: boolean,
): ParamAccessGuard | undefined {
  if (!test) return undefined;
  if (test.type === 'parenthesized_expression')
    return nullishGuard(test.firstNamedChild, local, branch);
  if (test.type === 'unary_expression' && test.firstChild?.type === '!')
    return nullishGuard(test.childForFieldName('argument'), local, !branch);
  if (test.type === 'identifier') return branch && test.text === local ? true : undefined;
  return comparedWithNull(test, local, branch);
}

function comparedWithNull(
  test: SyntaxNode,
  local: string,
  branch: boolean,
): ParamAccessGuard | undefined {
  if (test.type !== 'binary_expression') return undefined;
  const left = test.childForFieldName('left');
  const right = test.childForFieldName('right');
  const other = left?.type === 'null' ? right : left;
  if (
    other?.type !== 'identifier' ||
    other.text !== local ||
    (left?.type !== 'null' && right?.type !== 'null')
  )
    return undefined;
  const operator = test.childForFieldName('operator')?.type;
  if (operator === (branch ? '!=' : '==')) return true;
  const strict = branch ? '!==' : '===';
  return operator === strict ? 'null' : undefined;
}

function guardClause(statement: SyntaxNode, local: string): ParamAccessGuard | undefined {
  const guard = statement.previousNamedSibling;
  if (guard?.type !== 'if_statement' || guard.childForFieldName('alternative')) return undefined;
  let consequence = guard.childForFieldName('consequence');
  if (consequence?.type === 'statement_block' && consequence.namedChildCount === 1)
    consequence = consequence.firstNamedChild;
  if (consequence?.type !== 'return_statement' && consequence?.type !== 'throw_statement')
    return undefined;
  return nullishGuard(guard.childForFieldName('condition'), local, false);
}

function guardedAccess(access: SyntaxNode): ParamAccessGuard | undefined {
  const object = access.childForFieldName('object');
  if (object?.type !== 'identifier') return undefined;
  const expression = access.parent?.type === 'call_expression' ? access.parent : access;
  const parent = expression.parent;
  if (
    parent?.type === 'binary_expression' &&
    parent.childForFieldName('operator')?.type === '&&' &&
    parent.childForFieldName('right')?.id === expression.id
  )
    return nullishGuard(parent.childForFieldName('left'), object.text, true);
  if (parent?.type !== 'return_statement' && parent?.type !== 'expression_statement')
    return undefined;
  const block = parent.parent;
  const branch = block?.type === 'statement_block' && block.namedChildCount === 1 ? block : parent;
  const guard = branch.parent;
  if (guard?.type === 'if_statement' && guard.childForFieldName('consequence')?.id === branch.id)
    return nullishGuard(guard.childForFieldName('condition'), object.text, true);
  // An intervening assignment invalidates a preceding fact. Only an immediately preceding exit proves this access.
  return guardClause(parent, object.text);
}

/** Distances from the leaf keep defaults aligned when an inline member starts a shorter carrier path. */
function parameterDefaultSteps(root: SyntaxNode): Record<string, number[]> {
  const result: Record<string, number[]> = {};
  for (const params of root.descendantsOfType('formal_parameters')) {
    for (const param of params.namedChildren) {
      const pattern = param && objectPattern(param);
      if (pattern) collectDefaultSteps(pattern, result);
    }
  }
  return result;
}

function collectDefaultSteps(pattern: SyntaxNode, result: Record<string, number[]>): void {
  for (const field of collectObjectPatternFields(pattern)) {
    const steps = field.defaults.flatMap((value, i) =>
      providesObjectDefault(value) ? [field.path.length - 1 - i] : [],
    );
    if (steps.length) {
      const { row, column } = field.localNode.startPosition;
      result[`${row + 1}:${column}`] = steps;
    }
  }
}
