/** Binding patterns in formal parameters, shared by the two ECMAScript grammars. */
import type { Capture, CaptureMatch, IndexOperand } from 'gitnexus-shared';
import {
  outerParenthesizedExpression,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import {
  canonicalTypeScriptName,
  constAssertionOperand,
  isSymbolShadowed,
  isValueIdentifier,
  qualifiedHeritageName,
  unwrapLiteral,
  unwrappedType,
  JS_IDENT_PART,
  literalMethodName,
  SIMPLE_IDENT_RE,
} from './identifiers.js';
import { isArrayElementIndex, decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import { boundNames } from './write-paths.js';
import { stablePredicateReceiver } from './receiver-stability.js';
import { recordParamGuards, type ParamAccessGuard } from './module-kind.js';
import { reducesToContainedType } from './interpret.js';
import {
  guardUseKey,
  MAX_TESTS_PER_RECEIVER,
  namedUnion,
  positionOf,
  type ReceiverGuards,
} from './receiver-guards.js';
import { emptyInvocation } from './iteration.js';
import {
  NUMBER_PARAMETER,
  TUPLE_BINDING_PREFIX,
  tupleBinding,
  tupleElements,
  type TupleIndex,
  widenedIndex,
} from './tuple-elements.js';

const MAX_DESTRUCTURE_DEPTH = 6;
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

/** TypeScript wraps formals. JavaScript uses the pattern itself or the left side of a default. */
function parameterPattern(param: SyntaxNode): SyntaxNode {
  return param.childForFieldName('pattern') ?? param.childForFieldName('left') ?? param;
}

function objectPattern(param: SyntaxNode): SyntaxNode | null {
  const pattern = parameterPattern(param);
  return pattern.type === 'object_pattern' ? pattern : null;
}

/** Both ordinary and rest parameters can destructure a tuple. */
export function arrayParameterPattern(pattern: SyntaxNode | null) {
  if (pattern?.type === 'rest_pattern') pattern = pattern.firstNamedChild;
  return pattern?.type === 'array_pattern' ? pattern : undefined;
}

/** Preserve the local binder, a `...rest` binder included, even when no receiver type can be proved. */
export function captureDestructuredParamNames(
  fn: SyntaxNode,
  match: Record<string, Capture>,
): void {
  const names: string[] = [];
  for (const param of fn.childForFieldName('parameters')?.namedChildren ?? []) {
    const target = param && parameterPattern(param);
    const pattern = target?.type === 'rest_pattern' ? target.firstNamedChild : target;
    if (pattern?.type !== 'array_pattern' && pattern?.type !== 'object_pattern') continue;
    for (const local of boundNames(pattern)) names.push(canonicalTypeScriptName(local.text));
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
    optional = member.children.some((child) => child?.type === '?');
    node = member.childForFieldName('type')?.lastNamedChild ?? null;
    consumed++;
    if (optional && !leafDefaulted && consumed < field.path.length) return undefined;
  }
  return node ? { node, consumed, optional, leafDefaulted } : undefined;
}

/** A named union is evidence for a bound value. A carrier still needs
 * one object type before we can select another property from it. */
function leafParameterType(node: SyntaxNode, optional: boolean, defaulted: boolean, leaf: boolean) {
  // A default removes undefined, but cannot select a receiver from an optional union.
  if (leaf && !optional) {
    const arms = namedUnion(node);
    if (arms?.length) return arms.join(' | ');
  }
  return normalizeDestructureParamType(
    optional && !defaulted ? node.text + ' | undefined' : node.text,
    defaulted,
    leaf,
  );
}

function declaredFieldType(
  field: DestructuredParamField,
  annotation: SyntaxNode,
  defaulted: boolean,
): FieldType | undefined {
  const evidence = declaredFieldAnnotation(field, annotation, defaulted);
  if (!evidence) return;
  const { node, consumed, optional, leafDefaulted } = evidence;
  const name = leafParameterType(node, optional, leafDefaulted, consumed === field.path.length);
  return name ? { name, consumed, anchor: node } : undefined;
}

function arrayBindingTarget(child: SyntaxNode) {
  if (child.type === 'assignment_pattern') return child.childForFieldName('left');
  if (child.type === 'rest_pattern') return child.namedChildren.find((node) => !node.isExtra);
  return child;
}

/** Commas, including elisions, advance the slot. Nested patterns own their commas. */
function* arrayPositions(pattern: SyntaxNode) {
  const stack = [{ children: pattern.children.values(), index: 0 }];
  const path: number[] = [];
  let defaults: (SyntaxNode | null)[] | undefined;
  for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
    const child = frame.children.next().value;
    if (!child) {
      stack.pop();
      path.pop();
      defaults?.pop();
      continue;
    }
    if (child.type === ',') frame.index++;
    if (!child.isNamed || child.isExtra) continue;
    const local = arrayBindingTarget(child);
    if (local?.type !== pattern.type) {
      yield { path: [...path, frame.index], child, local, parentDefaults: defaults?.slice() };
    } else if (child.type === 'rest_pattern') {
      // Rest is last and destructures the remaining slots at the current offset.
      frame.children = local.children.values();
    } else {
      const fallback = child.childForFieldName('right');
      if (fallback) defaults ??= new Array(path.length).fill(null);
      defaults?.push(fallback);
      path.push(frame.index);
      stack.push({ children: local.children.values(), index: 0 });
    }
  }
}

interface ArrayBinding {
  local: SyntaxNode;
  path: number[];
  rest: boolean;
  /** Undefined means absent. An empty string records a default without a known constructor. */
  defaulted: string | undefined;
  /** Initializers for the enclosing patterns, in the same order as path. */
  parentDefaults?: readonly (SyntaxNode | null)[];
}

export function* arrayBindings(pattern: SyntaxNode): Generator<ArrayBinding> {
  for (const { path, child, local, parentDefaults } of arrayPositions(pattern)) {
    if (!isValueIdentifier(local)) continue;
    const value = child.type === 'assignment_pattern' && child.childForFieldName('right');
    yield {
      local,
      path,
      rest: child.type === 'rest_pattern',
      defaulted: value ? (newExprConstructorName(value) ?? '') : undefined,
      parentDefaults,
    };
  }
}

/** A labeled rest element has a rest_pattern name, an unlabeled one is a rest_type. */
function isTupleSpread(element: SyntaxNode): boolean {
  return element.type === 'rest_type' || element.childForFieldName('name')?.type === 'rest_pattern';
}

function fixedPositions(type: SyntaxNode) {
  const elements = type.namedChildren.filter((item) => !item.isExtra);
  const spread = elements.findIndex(isTupleSpread);
  const last = elements[spread];
  const rest =
    last?.type === 'rest_type'
      ? last.firstNamedChild
      : last?.childForFieldName('type')?.lastNamedChild;
  const repeated =
    spread === elements.length - 1 && rest?.type === 'array_type'
      ? rest.firstNamedChild
      : undefined;
  return { elements, fixed: spread < 0 ? elements.length : spread, repeated };
}

type TuplePositions = Map<number, ReturnType<typeof fixedPositions>>;

function tupleMemberType(tuple: SyntaxNode, index: number, positions: TuplePositions) {
  let slots = positions.get(tuple.id);
  if (!slots) {
    slots = fixedPositions(tuple);
    positions.set(tuple.id, slots);
  }
  if (index >= slots.fixed) {
    if (slots.repeated) return { type: slots.repeated, optional: false };
    return;
  }
  const slot = slots.elements[index];
  const optional = slot.type === 'optional_parameter' || slot.type === 'optional_type';
  if (slot.type === 'optional_type') return { type: slot.firstNamedChild, optional };
  if (slot.type === 'required_parameter' || slot.type === 'optional_parameter')
    return { type: slot.childForFieldName('type')?.lastNamedChild, optional };
  return { type: slot, optional };
}

function tupleParameterSlot(tuple: SyntaxNode, binding: ArrayBinding, positions: TuplePositions) {
  let type = tuple;
  let optional = false;
  let consumed = 0;
  let immutable = false;
  for (; consumed < binding.path.length; consumed++) {
    if (optional || (binding.rest && consumed === binding.path.length - 1)) break;
    const index = binding.path[consumed];
    immutable = false;
    while (type.type === 'readonly_type' || type.type === 'parenthesized_type') {
      immutable ||= type.type === 'readonly_type';
      type = type.lastNamedChild;
    }
    if (type.type === 'array_type') {
      type = type.firstNamedChild;
      continue;
    }
    if (type.type !== 'tuple_type') break;
    const member = tupleMemberType(type, index, positions);
    if (!member) break;
    if (!member.type) return;
    type = member.type;
    optional = member.optional;
  }
  return { type, optional, consumed, immutable };
}

function* tupleParameterElements(pattern: SyntaxNode, tuple: SyntaxNode) {
  const positions = new Map<number, ReturnType<typeof fixedPositions>>();
  for (const binding of arrayBindings(pattern)) {
    const slot = tupleParameterSlot(tuple, binding, positions);
    if (slot?.consumed === binding.path.length) yield { local: binding.local, type: slot.type };
  }
}

/** Keep the declared syntax for assignment narrowing. Never use the name
 * on the source side of a renamed binding as the local parameter. */
export function* typedParameterElements(parameter: SyntaxNode) {
  const pattern = parameter.childForFieldName('pattern');
  const type = parameter.childForFieldName('type')?.lastNamedChild;
  if (!pattern || !type) return;
  if (isValueIdentifier(pattern)) yield { local: pattern, type };
  const array = arrayParameterPattern(pattern);
  if (array) yield* tupleParameterElements(array, type);
  if (pattern.type !== 'object_pattern') return;
  for (const field of collectObjectPatternFields(pattern)) {
    const fact = declaredFieldAnnotation(field, type, false);
    if (fact && (!fact.optional || fact.leafDefaulted) && fact.consumed === field.path.length)
      yield { local: field.localNode, type: fact.node };
  }
}

/** `undefined`, `void 0` and parenthesised forms: a value that takes the binding default. */
function isUndefinedValue(node: SyntaxNode | null, shadowed?: () => boolean): boolean {
  node = unwrapLiteral(node);
  if (node?.type === 'undefined') return !(shadowed?.() ?? isSymbolShadowed(node, 'undefined'));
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

function emitArrayBinding(local: SyntaxNode, type: string, marker: string, out: CaptureMatch[]) {
  out.push({
    '@type-binding.name': syntheticCapture(
      '@type-binding.name',
      local,
      canonicalTypeScriptName(local.text),
    ),
    '@type-binding.type': syntheticCapture('@type-binding.type', local, type),
    [marker]: syntheticCapture(marker, local, type),
  });
}

function savedIndex(source: SyntaxNode, operand?: IndexOperand) {
  const token = operand?.kind === 'literal' ? operand.value : undefined;
  if (token === NUMBER_PARAMETER) return 'number';
  if (widenedIndex(token)) return token;
  const key = token?.startsWith('n:p:')
    ? token.slice(4)
    : literalMethodName(source.childForFieldName('index'));
  const index = Number(key);
  if (isArrayElementIndex(index) && String(index) === key) return index;
}

/** A saved constant subscript selects the same slot as positional destructuring.
 * Delay resolution until lexical claims, tuple aliases and their imports are bound. */
export function captureIndexedBinding(
  local: SyntaxNode,
  value: SyntaxNode,
  out: CaptureMatch[],
  operands: readonly IndexOperand[] | ((node: SyntaxNode) => IndexOperand | undefined),
): void {
  const declaration = local.parent;
  if (
    declaration?.parent?.childForFieldName('kind')?.type !== 'const' ||
    declaration.childForFieldName('type')
  )
    return;
  const path: TupleIndex[] = [];
  let source = value;
  while (source.type === 'subscript_expression') {
    if (path.length === MAX_DESTRUCTURE_DEPTH) return;
    const operand = typeof operands === 'function' ? operands(source) : operands[path.length];
    const index = savedIndex(source, operand);
    if (index === undefined) return;
    path.push(index);
    source = unwrapLiteral(source.childForFieldName('object'));
    if (!source) return;
  }
  if (source.type !== 'identifier') return;
  path.reverse();
  const slot = tupleBinding(source.text, path, 'index', undefined);
  if (local.type !== 'array_pattern')
    return emitArrayBinding(local, slot, '@type-binding.destructured', out);
  for (const item of arrayBindings(local)) {
    if (item.parentDefaults?.some(Boolean)) continue;
    const type = tupleBinding(slot, item.path, item.rest, tupleDefault(item));
    emitArrayBinding(item.local, type, '@type-binding.destructured', out);
  }
}

// Only a written tuple slot is guaranteed to exist. Array elements
// and the repeated tail of a rest tuple can both be absent.
function fixedTupleElement(type: SyntaxNode) {
  const element = type.parent?.type === 'type_annotation' ? type.parent.parent : type;
  return element?.parent?.type === 'tuple_type';
}

/** Preserve a directly named fallback until value bindings are available. */
function tupleDefault(binding: ArrayBinding) {
  if (binding.defaulted !== '') return binding.defaulted;
  const value = unwrapLiteral(binding.local.parent?.childForFieldName('right') ?? null);
  if (isUndefinedValue(value)) return 'void';
  if (value?.type === 'identifier') return 'typeof ' + canonicalTypeScriptName(value.text);
  if (value?.type === 'null') return 'null';
  if (value?.type !== 'call_expression' || value.childForFieldName('optional_chain')) return '';
  const fn = value.childForFieldName('function');
  const args = value.childForFieldName('arguments');
  if (fn?.type === 'identifier' && args?.type === 'arguments' && !args.namedChildCount)
    return canonicalTypeScriptName(fn.text) + '()';
  return '';
}

function arrayBindingSpelling(
  source: SyntaxNode,
  binding: ArrayBinding,
  slot: ReturnType<typeof tupleParameterSlot>,
  parameter: boolean,
): string {
  const { path, rest, defaulted } = binding;
  const raw = slot?.type.text ?? source.text;
  const element = slot?.optional ? raw + '?' : raw;
  if (slot?.consumed !== path.length) {
    const remaining = slot?.consumed ? path.slice(slot.consumed) : path;
    return tupleBinding(element, remaining, rest, tupleDefault(binding));
  }
  if (slot.type.parent?.type === 'array_type') {
    const array = (slot.immutable ? 'readonly ' : '') + slot.type.parent.text;
    return tupleBinding(array, path.slice(-1), false, tupleDefault(binding));
  }
  if (defaulted === undefined) {
    const direct = parameter && leafParameterType(slot.type, slot.optional, false, true);
    return direct || tupleBinding('[' + element + ']', [0], false, defaulted);
  }
  // A typed default cannot select one of several named owners. Preserve
  // optionality until a fallback can be checked at its declaration.
  const fixed = !slot.optional && fixedTupleElement(slot.type);
  const normalized = normalizeDestructureParamType(raw, Boolean(defaulted), true);
  if (fixed && !defaulted && normalized && !normalized.includes('|')) return normalized;
  const declared = (normalized ?? raw) + (fixed ? '' : '?');
  return tupleBinding('[' + declared + ']', [0], false, tupleDefault(binding));
}

/** JSDoc supplies a spelling instead of a type node. Keep each fixed slot small
 * and defer nested paths, aliases and default values to the usual tuple projection. */
export function emitJsDocTupleParams(pattern: SyntaxNode, type: string, out: CaptureMatch[]) {
  const slots = tupleElements(type);
  if (!slots) return;
  for (const binding of arrayBindings(pattern)) {
    if (binding.parentDefaults?.some(Boolean)) continue;
    const { local, path, rest } = binding;
    const slot = slots[path[0]];
    const fixed = slot && !slot.startsWith('...') && !(rest && path.length === 1);
    const spelling = tupleBinding(
      fixed ? '[' + slot + ']' : type,
      fixed ? [0, ...path.slice(1)] : path,
      rest,
      tupleDefault(binding),
    );
    emitArrayBinding(local, spelling, '@type-binding.parameter', out);
  }
}

export function emitDestructuredParams(
  param: SyntaxNode,
  pattern: SyntaxNode,
  out: CaptureMatch[],
): void {
  const type = param.childForFieldName('type')?.lastNamedChild;
  const value = param.childForFieldName('value');
  const parameter = param.type !== 'variable_declarator';
  const marker = parameter ? '@type-binding.parameter' : '@type-binding.annotation';
  const source = type ?? value;
  if (!source) return;
  if (type || source.type === 'identifier') {
    // Project written slots once. A deferred local needs only its own element,
    // while an alias or source identifier still needs the path after binding.
    const positions: TuplePositions = new Map();
    for (const binding of arrayBindings(pattern)) {
      const slot = type && tupleParameterSlot(type, binding, positions);
      const spelling = arrayBindingSpelling(source, binding, slot, parameter);
      emitArrayBinding(binding.local, spelling, type ? marker : '@type-binding.destructured', out);
    }
    return;
  }
  emitArrayConstructors(source, pattern, out);
}

function literalOperand(node: SyntaxNode | null): SyntaxNode | null {
  const operand = unwrapLiteral(node);
  return unwrapLiteral(constAssertionOperand(operand) ?? operand);
}

function literalPositions(array: SyntaxNode) {
  const elements: SyntaxNode[] = [];
  let index = 0;
  for (const child of array.children) {
    if (child.type === 'spread_element') return { elements, fixed: index };
    if (child.type === ',') index++;
    else if (child.isNamed && !child.isExtra) elements[index] = child;
  }
  return { elements, fixed: Infinity };
}

/** A missing or undefined parent can supply its own literal initializer.
 * An unknown parent cannot establish the contents of its nested pattern. */
function literalSlot(
  source: SyntaxNode,
  { path, parentDefaults }: ArrayBinding,
  positions: Map<number, ReturnType<typeof literalPositions>>,
  shadowed: () => boolean,
): SyntaxNode | null | 'unknown' {
  let value: SyntaxNode | null = source;
  for (let depth = 0; depth < path.length; depth++) {
    const index = path[depth];
    if (value?.type !== 'array') return 'unknown';
    let slots = positions.get(value.id);
    if (!slots) {
      slots = literalPositions(value);
      positions.set(value.id, slots);
    }
    if (index >= slots.fixed) return 'unknown';
    value = literalOperand(slots.elements[index] ?? null);
    const fallback = parentDefaults?.[depth];
    if (fallback && (!value || isUndefinedValue(value, shadowed))) value = literalOperand(fallback);
  }
  return value;
}

function emitArrayConstructors(source: SyntaxNode, pattern: SyntaxNode, out: CaptureMatch[]): void {
  const literal = literalOperand(source);
  if (literal?.type !== 'array') return;
  const positions = new Map<number, ReturnType<typeof literalPositions>>();
  let shadowed: boolean | undefined;
  const shadowsUndefined = () => (shadowed ??= isSymbolShadowed(literal, 'undefined'));
  for (const binding of arrayBindings(pattern)) {
    if (binding.rest) continue;
    const { local, defaulted } = binding;
    const value = literalSlot(literal, binding, positions, shadowsUndefined);
    if (value === 'unknown') continue;
    const name =
      defaulted && (!value || isUndefinedValue(value, shadowsUndefined))
        ? defaulted
        : newExprConstructorName(value);
    if (name) emitArrayBinding(local, name, '@type-binding.constructor', out);
  }
}

function emitObjectParameter(param: SyntaxNode, emit: EmitParamField): void {
  const pattern = objectPattern(param);
  if (!pattern) return;
  const type = param.childForFieldName('type')?.lastNamedChild;
  const value = param.childForFieldName('value');
  for (const field of collectObjectPatternFields(pattern)) {
    const evidence = type
      ? declaredFieldType(field, type, providesObjectDefault(value))
      : inferredFieldType(field, value);
    if (evidence) emit(field, evidence);
  }
}

// The parameter query sees the wrapper. Keep the same inner annotation as
// an ungrouped array or nullable union.
function emitGroupedParameter(param: SyntaxNode, pattern: SyntaxNode, out: CaptureMatch[]) {
  const written = param.childForFieldName('type')?.lastNamedChild;
  if (written?.type !== 'parenthesized_type') return;
  const type = unwrappedType(written);
  if (type && ['array_type', 'generic_type', 'union_type', 'readonly_type'].includes(type.type))
    emitDirectParamBinding(pattern.text, type.text, pattern, out);
}

export function synthesizeTsDestructuredParamBindings(root: SyntaxNode, out: CaptureMatch[]): void {
  const emit = createParamFieldEmitter(out);
  const bindings = root.descendantsOfType([
    'array_pattern',
    'required_parameter',
    'optional_parameter',
  ]);
  for (const pattern of bindings) {
    if (pattern.type === 'array_pattern' && pattern.parent?.type === 'variable_declarator') {
      emitDestructuredParams(pattern.parent, pattern, out);
    }
  }
  for (const param of bindings) {
    if (param.type === 'array_pattern') continue;
    const pattern = param.childForFieldName('pattern');
    if (pattern?.type === 'identifier') {
      emitGroupedParameter(param, pattern, out);
      continue;
    }
    if (param.type !== 'required_parameter') continue;
    const array = arrayParameterPattern(pattern);
    if (array) emitDestructuredParams(param, array, out);
    else emitObjectParameter(param, emit);
  }
}

function emitJsDefault(param: SyntaxNode, emit: EmitParamField, out: CaptureMatch[]): void {
  const pattern = parameterPattern(param);
  if (pattern.type === 'identifier' && param.type === 'assignment_pattern') {
    const value = unwrapLiteral(param.childForFieldName('right'));
    const constructor = newExprConstructorName(value);
    if (constructor)
      emitDirectParamBinding(
        canonicalTypeScriptName(pattern.text),
        constructor,
        pattern,
        out,
        true,
      );
    else if (value?.type === 'call_expression') {
      const callee = value.childForFieldName('function');
      if (callee?.type === 'identifier')
        emitArrayBinding(pattern, canonicalTypeScriptName(callee.text), '@type-binding.alias', out);
    }
    return;
  }
  if (pattern.type !== 'object_pattern') return;
  for (const field of collectObjectPatternFields(pattern)) {
    const inferred = inferredFieldType(field, param.childForFieldName('right'));
    if (inferred) emit(field, inferred);
  }
}

export function synthesizeJsDestructuredParamDefaults(
  root: SyntaxNode,
  documented: ReadonlySet<number>,
  emit: EmitParamField,
  out: CaptureMatch[],
): void {
  for (const params of root.descendantsOfType('formal_parameters')) {
    for (const param of params.namedChildren) {
      if (param && !documented.has(param.id)) emitJsDefault(param, emit, out);
    }
  }
}

// A guard of xs in `const x = xs.slice()[0]` belongs to the array, not to
// x. Direct slots are looked up at the local declaration, calls at their span.
function savedIndexGuard(access: SyntaxNode) {
  const declaration = access.parent;
  if (
    declaration?.type !== 'variable_declarator' ||
    declaration.parent?.childForFieldName('kind')?.type !== 'const'
  )
    return;
  const local = declaration.childForFieldName('name');
  if (local?.type !== 'identifier') return;
  const base = access.childForFieldName('object');
  const call = base?.type === 'call_expression' && base;
  const method = call && call.childForFieldName('function');
  const receiver =
    method && method.type === 'member_expression' ? method.childForFieldName('object') : base;
  if (receiver?.type !== 'identifier') return;
  const statement = leadingStatement(access);
  if (!statement) return;
  const test = statementGuard(statement);
  const guard = test ? nullishGuard(test.condition, receiver, test.positive) : false;
  if (call) {
    // A prior statement or a default initializer could install a different
    // method. Only forward an immediate read from the incoming parameter.
    const first = test?.condition?.parent ?? statement;
    const body = first.parent;
    const params = body?.parent?.childForFieldName('parameters');
    if (
      !params ||
      body.parent.childForFieldName('body')?.id !== body.id ||
      first.previousNamedSibling ||
      (test && !guard) ||
      params.namedChildren.some((param) => param.childForFieldName('value'))
    )
      return;
  } else if (!guard) return;
  return { position: positionOf(call || local), guard: guard ?? false };
}

/** A nullable parameter field may be dereferenced at an optional access or after an explicit guard. */
export function recordParamAccessGuards(
  root: SyntaxNode,
  filePath: string,
  matches: readonly CaptureMatch[],
): void {
  if (
    !matches.some(
      (match) =>
        match['@scope.lexical-names'] ||
        match['@type-binding.map-tuple-entry'] ||
        match['@call-result-assignment.element']?.text.startsWith('index') ||
        match['@type-binding.type']?.text.startsWith(TUPLE_BINDING_PREFIX),
    )
  )
    return;
  const safe: Record<string, ParamAccessGuard> = {};
  let saved: Record<string, ParamAccessGuard | false> | undefined;
  for (const access of root.descendantsOfType(['member_expression', 'subscript_expression'])) {
    if (access.type === 'subscript_expression') {
      const check = savedIndexGuard(access);
      if (check) {
        saved ??= {};
        saved[check.position] = check.guard;
      }
      continue;
    }
    const guard = guardedAccess(access);
    if (guard) safe[`${access.startPosition.row + 1}:${access.startPosition.column}`] = guard;
  }
  const defaults = parameterDefaultSteps(root);
  if (saved || Object.keys(safe).length || Object.keys(defaults).length)
    recordParamGuards(filePath, safe, defaults, saved);
}

// A bracketed literal and a dotted name refer to the same member.
// A dynamic key, including a variable spelled like the member, does not prove it.
function sameLiteralMember(access: SyntaxNode | null, indexed: SyntaxNode) {
  if (access?.type !== 'member_expression' || indexed.type !== 'subscript_expression') return false;
  const object = access.childForFieldName('object');
  const property = access.childForFieldName('property');
  return (
    object?.type === 'identifier' &&
    property?.type === 'property_identifier' &&
    sameGuardValue(indexed.childForFieldName('object'), object) &&
    literalMethodName(indexed.childForFieldName('index')) === canonicalTypeScriptName(property.text)
  );
}

/** Only a stable identifier path can match a separate test. In particular,
 * two calls with the same source text need not return the same object. */
function sameGuardValue(test: SyntaxNode | null, value: SyntaxNode): boolean {
  if (test?.type !== value.type)
    return test?.type === 'subscript_expression'
      ? sameLiteralMember(value, test)
      : sameLiteralMember(test, value);
  if (value.type === 'identifier')
    return canonicalTypeScriptName(test.text) === canonicalTypeScriptName(value.text);
  if (value.type === 'subscript_expression') {
    const object = value.childForFieldName('object');
    if (object?.type !== 'identifier' || !sameGuardValue(test.childForFieldName('object'), object))
      return false;
    const index = value.childForFieldName('index');
    const compared = test.childForFieldName('index');
    if (index?.type === 'identifier') return sameGuardValue(compared, index);
    const key = literalMethodName(index);
    return key !== undefined && key === literalMethodName(compared);
  }
  const name = qualifiedHeritageName(value);
  return name !== undefined && qualifiedHeritageName(test) === name;
}

function typeOfGuard(
  value: SyntaxNode,
  other: SyntaxNode,
  local: SyntaxNode,
  equal: boolean,
): ParamAccessGuard | undefined {
  if (
    other.type !== 'string' ||
    !sameGuardValue(unwrapLiteral(value.childForFieldName('argument')), local)
  )
    return;
  const kind = decodeStringLiteral(other.text);
  // A positive typeof test narrows the member being called. Its
  // complement does not prove an arbitrary indexed read is missing.
  if (equal) return (kind === 'function' && local.type === 'member_expression') || undefined;
  if (kind === 'undefined') return 'undefined';
}

/** A comparison must test this exact path. A local named undefined is an ordinary value. */
function nullishOperand(
  value: SyntaxNode | null,
  other: SyntaxNode | null,
  local: SyntaxNode,
  strict: boolean,
  equal = false,
): ParamAccessGuard | undefined {
  if (!other) return;
  if (value?.type === 'unary_expression' && value.childForFieldName('operator')?.type === 'typeof')
    return typeOfGuard(value, other, local, equal);
  if (equal || !sameGuardValue(value, local)) return;
  if (other.type === 'null') return strict ? 'null' : true;
  // Evaluating an arbitrary void expression can overwrite the tested property.
  if (
    other.type === 'unary_expression' &&
    unwrapLiteral(other.childForFieldName('argument'))?.type !== 'number'
  )
    return;
  if (isUndefinedValue(other)) return strict ? 'undefined' : true;
}

/** A direct nullish write clears the same literal slot before the next statement. */
export function clearsIndexedRead(previous: SyntaxNode | null | undefined, local: SyntaxNode) {
  return !!nullishWrite(previous, local, true);
}

// Multiple statements can introduce a shadowing declaration or another
// write. Only a single direct expression can establish this proof.
function singleBranchExpression(branch: SyntaxNode | null) {
  if (branch?.type === 'else_clause') branch = branch.lastNamedChild;
  if (branch?.type === 'statement_block' && branch.namedChildCount === 1)
    return branch.firstNamedChild;
  return branch;
}

function branchFieldClear(statement: SyntaxNode, receiver: SyntaxNode) {
  const alternative = statement.childForFieldName('alternative');
  if (!alternative) return;
  const first = nullishWrite(
    singleBranchExpression(statement.childForFieldName('consequence')),
    receiver,
    false,
  );
  if (!first) return;
  const second = nullishWrite(singleBranchExpression(alternative), receiver, false);
  if (second) return first === second ? first : 'nullish';
}

export function recordClearedField(
  previous: SyntaxNode,
  receiver: SyntaxNode,
  callee: SyntaxNode,
  guards: ReceiverGuards,
) {
  const written =
    previous.type === 'if_statement'
      ? branchFieldClear(previous, receiver)
      : nullishWrite(previous, receiver, false);
  if (!written) return;
  const key = guardUseKey(callee);
  if (!key) return;
  guards.instanceAccess ??= {};
  guards.instanceAccess[key] = written;
}

/** A single expression in an anonymous synchronous function has no local declarations. */
export function singleWriterExpression(fn: SyntaxNode, concise = false) {
  if (fn.childForFieldName('name') || fn.children.some((part) => part.type === 'async')) return;
  const body = fn.childForFieldName('body');
  if (body?.type !== 'statement_block') return concise ? body : undefined;
  const statements = body.namedChildren.filter((part) => !part.isExtra);
  if (statements.length === 1 && statements[0].type === 'expression_statement')
    return statements[0].firstNamedChild;
}

function writtenProperty(node: SyntaxNode) {
  if (node.type === 'assignment_expression') return unwrapLiteral(node.childForFieldName('left'));
  if (node.type === 'unary_expression' && node.childForFieldName('operator')?.type === 'delete') {
    const field = node.childForFieldName('argument');
    if (field?.type === 'member_expression') return field;
  }
}

/** A parameterless inline call cannot shadow the receiver except for arguments. */
export function immediatePropertyWrite(call: SyntaxNode) {
  for (let depth = 0; depth < MAX_TESTS_PER_RECEIVER; depth++) {
    const fn = unwrapLiteral(emptyInvocation(call) ?? null);
    if (fn?.type !== 'arrow_function' && fn?.type !== 'function_expression') return;
    if (fn.childForFieldName('parameters')?.namedChildCount !== 0) return;
    const node = unwrapLiteral(singleWriterExpression(fn, true) ?? null);
    if (!node) return;
    if (node.type === 'call_expression') {
      call = node;
      continue;
    }
    const target = writtenProperty(node);
    const owner = target?.childForFieldName('object');
    if (
      target &&
      owner?.type === 'identifier' &&
      canonicalTypeScriptName(owner.text) !== 'arguments'
    )
      return { node, target };
    return;
  }
}

/** The lexical pass has already selected the same field on this write. */
export function clearedPropertyValue(write: SyntaxNode) {
  const target = writtenProperty(write);
  if (target) return nullishWrite(write.parent, target, false);
}

function nullishWrite(
  previous: SyntaxNode | null | undefined,
  local: SyntaxNode,
  computedDelete: boolean,
): 'null' | 'undefined' | undefined {
  if (previous?.type !== 'expression_statement') return;
  const expression = unwrapLiteral(previous.firstNamedChild);
  const assignment =
    !computedDelete && expression?.type === 'call_expression'
      ? immediatePropertyWrite(expression)?.node
      : expression;
  if (
    assignment?.type === 'unary_expression' &&
    assignment.childForFieldName('operator')?.type === 'delete'
  ) {
    const target = assignment.childForFieldName('argument');
    // A computed or parenthesized delete does not narrow a declared property.
    if (!computedDelete && target?.type !== 'member_expression') return;
    if (sameGuardValue(unwrapLiteral(target), local)) return 'undefined';
    return;
  }
  if (assignment?.type !== 'assignment_expression') return;
  const target = unwrapLiteral(assignment.childForFieldName('left'));
  const value = unwrapLiteral(assignment.childForFieldName('right'));
  const written = nullishOperand(target, value, local, true);
  if (written !== true) return written;
}

function comparedWithNull(
  test: SyntaxNode,
  local: SyntaxNode,
  branch: boolean,
): ParamAccessGuard | undefined {
  if (test.type !== 'binary_expression') return;
  const operator = test.childForFieldName('operator')?.type;
  if (operator !== '===' && operator !== '!==' && operator !== '==' && operator !== '!=') return;
  const strict = operator.length === 3;
  const equal = (operator[0] === '=') === branch;
  const left = unwrapLiteral(test.childForFieldName('left'));
  const right = unwrapLiteral(test.childForFieldName('right'));
  return (
    nullishOperand(left, right, local, strict, equal) ??
    nullishOperand(right, left, local, strict, equal)
  );
}

function directReceiverTest(test: SyntaxNode | null, local: SyntaxNode, invalidated?: () => void) {
  test = unwrapLiteral(test);
  while (test?.type === 'unary_expression' && test.firstChild?.type === '!')
    test = unwrapLiteral(test.childForFieldName('argument'));
  if (test?.type === 'binary_expression')
    return (
      test.childForFieldName('operator')?.type === 'instanceof' &&
      test.childForFieldName('right')?.type === 'identifier' &&
      sameGuardValue(unwrapLiteral(test.childForFieldName('left')), local)
    );
  if (test?.type !== 'call_expression' || test.childForFieldName('function')?.type !== 'identifier')
    return false;
  const args = test.childForFieldName('arguments');
  if (args?.namedChildCount !== 1 || !sameGuardValue(unwrapLiteral(args.firstNamedChild), local))
    return false;
  const stable = stablePredicateReceiver(test, local);
  if (stable === false) invalidated?.();
  return stable === true;
}

function presenceTest(test: SyntaxNode | null, local: SyntaxNode, branch: boolean) {
  while (test?.type === 'unary_expression' && test.firstChild?.type === '!') {
    test = unwrapLiteral(test.childForFieldName('argument'));
    branch = !branch;
  }
  if (!test) return;
  if (branch && sameGuardValue(test, local)) return true;
  return comparedWithNull(test, local, branch);
}

// A fresh test after the call is sufficient. A test before it requires
// evidence that the callee cannot replace the captured binding.
function guardedIdentifier(
  first: SyntaxNode | null,
  second: SyntaxNode | null,
  local: SyntaxNode,
  branch: boolean,
  invalidated?: () => void,
) {
  if (local.type !== 'identifier' || !first || !second) return;
  const last = presenceTest(second, local, branch);
  if (last) return last;
  const earlier = presenceTest(first, local, branch);
  if (earlier && directReceiverTest(second, local, invalidated)) return earlier;
}

/** Match only a direct test, or two tests of the same read without an intervening write. */
export function nullishGuard(
  test: SyntaxNode | null,
  local: SyntaxNode,
  branch: boolean,
  invalidated?: () => void,
): ParamAccessGuard | undefined {
  test = unwrapLiteral(test);
  while (test?.type === 'unary_expression' && test.firstChild?.type === '!') {
    test = unwrapLiteral(test.childForFieldName('argument'));
    branch = !branch;
  }
  if (!test) return;
  if (branch && sameGuardValue(test, local)) return true;
  if (
    test.type !== 'binary_expression' ||
    test.childForFieldName('operator')?.type !== (branch ? '&&' : '||')
  )
    return comparedWithNull(test, local, branch);
  const first = unwrapLiteral(test.childForFieldName('left'));
  const second = unwrapLiteral(test.childForFieldName('right'));
  const a = first && comparedWithNull(first, local, branch);
  const b = second && comparedWithNull(second, local, branch);
  if (a && b) return a === b ? a : true;
  return guardedIdentifier(first, second, local, branch, invalidated);
}

export type PreviousStatement = (statement: SyntaxNode) => SyntaxNode | null | undefined;

export function emptyIndexBranch(node: SyntaxNode | null | undefined) {
  return (
    !node ||
    node.type === 'empty_statement' ||
    (node.type === 'statement_block' &&
      node.namedChildren.every((child) => child.isExtra || child.type === 'empty_statement'))
  );
}

function guardClause(guard: SyntaxNode | null | undefined) {
  if (guard?.type !== 'if_statement') return;
  const alternate = guard.childForFieldName('alternative');
  let consequence = guard.childForFieldName('consequence');
  if (alternate) {
    if (!emptyIndexBranch(consequence)) return;
    consequence = alternate.lastNamedChild;
  }
  if (consequence?.type === 'statement_block' && consequence.namedChildCount === 1)
    consequence = consequence.firstNamedChild;
  if (consequence?.type !== 'return_statement' && consequence?.type !== 'throw_statement') return;
  return { condition: guard.childForFieldName('condition'), positive: !!alternate };
}

function statementGuard(statement: SyntaxNode, previous?: PreviousStatement) {
  const block = statement.parent;
  const branch =
    block?.type === 'statement_block' && block.firstNamedChild?.id === statement.id
      ? block
      : statement;
  const parent = branch.parent;
  const guard = parent?.type === 'else_clause' ? parent.parent : parent;
  if (guard?.type === 'if_statement') {
    if (guard.childForFieldName('consequence')?.id === branch.id)
      return { condition: guard.childForFieldName('condition'), positive: true };
    if (parent?.type === 'else_clause')
      return { condition: guard.childForFieldName('condition'), positive: false };
  }
  // An intervening assignment invalidates a preceding fact. Only an immediately preceding exit proves this access.
  return guardClause(previous ? previous(statement) : statement.previousNamedSibling);
}

function testedMember(
  test: SyntaxNode | null,
  object: SyntaxNode,
  positive: boolean,
  access: SyntaxNode,
  facts: ReceiverGuards,
) {
  test = unwrapLiteral(test);
  while (test?.type === 'unary_expression' && test.firstChild?.type === '!') {
    test = unwrapLiteral(test.childForFieldName('argument'));
    positive = !positive;
  }
  if (
    test?.type !== 'binary_expression' ||
    test.childForFieldName('operator')?.type !== 'instanceof' ||
    !sameGuardValue(unwrapLiteral(test.childForFieldName('left')), object)
  )
    return false;
  const property = access.childForFieldName('property') ?? access.childForFieldName('index');
  if (!property) return positive;
  const key = positionOf(property);
  const constructor = unwrapLiteral(test.childForFieldName('right'));
  if (constructor) {
    facts.directInstanceAccess ??= {};
    facts.directInstanceAccess[key] = positionOf(constructor);
  }
  if (positive) {
    facts.instanceAccess ??= {};
    facts.instanceAccess[key] = true;
  }
  return positive;
}

function invokedAccess(access: SyntaxNode) {
  let callee = outerParenthesizedExpression(access);
  if (callee.parent?.type === 'non_null_expression')
    callee = outerParenthesizedExpression(callee.parent);
  const call = callee.parent;
  return call?.type === 'call_expression' ? outerParenthesizedExpression(call) : callee;
}

function priorReceiverCheck(
  test: SyntaxNode | null,
  object: SyntaxNode,
  previous?: PreviousStatement,
  invalidated?: () => void,
) {
  const statement = test?.parent;
  if (object.type !== 'identifier' || statement?.type !== 'if_statement') return;
  const earlier = statementGuard(statement, previous);
  const checked = earlier && nullishGuard(earlier.condition, object, earlier.positive);
  if (checked && directReceiverTest(test, object, invalidated)) return checked;
}

export function guardedAccess(
  access: SyntaxNode,
  previous?: PreviousStatement,
  facts?: ReceiverGuards,
): ParamAccessGuard | undefined {
  const written = access.childForFieldName('object');
  const asserted = written?.type === 'non_null_expression';
  const optional = asserted || !!access.childForFieldName('optional_chain');
  const object = unwrapLiteral(asserted ? written.firstNamedChild : written);
  const member = object?.type === 'member_expression' || object?.type === 'subscript_expression';
  if (optional && (!member || !facts)) return true;
  if (!member && object?.type !== 'identifier') return;
  const expression = invokedAccess(access);
  const guard = expressionGuard(expression, previous);
  if (
    facts &&
    member &&
    guard &&
    testedMember(guard.condition, object, guard.positive, access, facts)
  )
    return true;
  if (optional) return true;
  if (guard && object.type !== 'subscript_expression') {
    const invalidated = () => {
      const key = facts && guardUseKey(access);
      if (!key || !facts) return;
      facts.assignments ??= {};
      facts.assignments[key] = null;
    };
    return (
      nullishGuard(guard.condition, object, guard.positive, invalidated) ??
      priorReceiverCheck(guard.condition, object, previous, invalidated)
    );
  }
}

// The first initializer, a return operand or an expression statement can
// read a property immediately after a guard or write. A later initializer
// may have already run user code and invalidated the earlier value.
export function leadingStatement(expression: SyntaxNode, parent = expression.parent) {
  if (parent?.type === 'return_statement' || parent?.type === 'expression_statement') return parent;
  if (
    parent?.type !== 'variable_declarator' ||
    parent.childForFieldName('value')?.id !== expression.id
  )
    return;
  const statement = parent.parent;
  if (
    (statement?.type === 'lexical_declaration' || statement?.type === 'variable_declaration') &&
    statement.firstNamedChild?.id === parent.id
  )
    return statement;
}

function expressionGuard(expression: SyntaxNode, previous?: PreviousStatement) {
  const parent = expression.parent;
  if (
    parent?.type === 'binary_expression' &&
    parent.childForFieldName('right')?.id === expression.id
  ) {
    const operator = parent.childForFieldName('operator')?.type;
    if (operator === '&&' || operator === '||' || operator === '??')
      return { condition: parent.childForFieldName('left'), positive: operator === '&&' };
  }
  if (
    parent?.type === 'ternary_expression' &&
    parent.childForFieldName('condition')?.id !== expression.id
  )
    return {
      condition: parent.childForFieldName('condition'),
      positive: parent.childForFieldName('consequence')?.id === expression.id,
    };
  const statement = leadingStatement(expression, parent);
  if (statement) return statementGuard(statement, previous);
}

export function guardedExpression(
  expression: SyntaxNode,
  object: SyntaxNode,
  previous?: PreviousStatement,
  inverse = false,
) {
  const guard = expressionGuard(expression, previous);
  if (guard) return nullishGuard(guard.condition, object, guard.positive !== inverse);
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
