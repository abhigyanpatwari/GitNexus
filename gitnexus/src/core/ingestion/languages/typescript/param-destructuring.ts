/** Object binding patterns in formal parameters, shared by the two ECMAScript grammars. */
import type { Capture, CaptureMatch } from 'gitnexus-shared';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalTypeScriptName } from './identifiers.js';
import { recordParamGuards } from './module-kind.js';
import { reducesToContainedType } from './interpret.js';

const MAX_DESTRUCTURE_DEPTH = 6;
export const JS_IDENT_PART = '[$_\\p{ID_Start}][$\\p{ID_Continue}\\u200C\\u200D]*';
const SIMPLE_IDENT_RE = new RegExp(`^${JS_IDENT_PART}$`, 'u');
const DOTTED_IDENT_RE = new RegExp(`^${JS_IDENT_PART}(?:\\.${JS_IDENT_PART})*$`, 'u');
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
      : undefined;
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
  return parts.reverse().join('.');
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

export function createParamFieldEmitter(
  out: CaptureMatch[],
  nextIndex?: () => number,
): EmitParamField {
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
      carrier = `__destruct_param_:${nextIndex?.() ?? carriers.size}`;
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

/** Preserve the local binder even when no receiver type can be proved. */
export function captureDestructuredParamNames(
  fn: SyntaxNode,
  match: Record<string, Capture>,
): void {
  const names: string[] = [];
  for (const param of fn.childForFieldName('parameters')?.namedChildren ?? []) {
    const pattern = param && objectPattern(param);
    if (pattern) {
      for (const field of collectObjectPatternFields(pattern)) names.push(field.localName);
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

function declaredFieldType(
  field: DestructuredParamField,
  annotation: SyntaxNode,
  defaulted: boolean,
): FieldType | undefined {
  let node: SyntaxNode | null = annotation;
  let consumed = 0;
  let optional = false;
  while (node?.type === 'object_type' && consumed < field.path.length) {
    const member = inlineProperty(node, field.path[consumed]);
    if (!member) return undefined;
    defaulted = newExprConstructorName(field.defaults[consumed]) !== undefined;
    optional = member.children.some((child) => child?.type === '?') && !defaulted;
    node = member.childForFieldName('type')?.lastNamedChild ?? null;
    consumed++;
    if (optional && consumed < field.path.length) return undefined;
  }
  if (!node) return undefined;
  const spelling = optional ? node.text + ' | undefined' : node.text;
  const name = normalizeDestructureParamType(spelling, defaulted, consumed === field.path.length);
  return name ? { name, consumed, anchor: node } : undefined;
}

function objectLiteralValue(object: SyntaxNode, key: string): SyntaxNode | null {
  // A later computed key or spread can overwrite an earlier property.
  for (const member of [...object.namedChildren].reverse()) {
    if (!member || member.isExtra) continue;
    if (member.type !== 'pair') return null;
    const name = propertyKey(member.childForFieldName('key'));
    if (!name) return null;
    if (name === key) return member.childForFieldName('value');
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
    value = (value && objectLiteralValue(value, key)) ?? field.defaults[consumed] ?? null;
  }
  return undefined;
}

export function synthesizeTsDestructuredParamBindings(root: SyntaxNode, out: CaptureMatch[]): void {
  const emit = createParamFieldEmitter(out);
  for (const param of root.descendantsOfType('required_parameter')) {
    const pattern = objectPattern(param);
    if (!pattern) continue;
    const type = param.childForFieldName('type')?.lastNamedChild;
    const value = param.childForFieldName('value');
    for (const field of collectObjectPatternFields(pattern)) {
      const evidence = type
        ? declaredFieldType(field, type, value !== null)
        : inferredFieldType(field, value);
      if (evidence) emit(field, evidence);
    }
  }
}

export function emitCarrierGroup(
  fields: readonly DestructuredParamField[],
  consumed: number,
  name: string,
  anchor: SyntaxNode,
  index: number,
  inferred: boolean,
  out: CaptureMatch[],
  bound: Set<number>,
): void {
  const emit = createParamFieldEmitter(out, () => index);
  for (const field of fields) {
    bound.add(field.localNode.id);
    emit(field, { name, consumed, anchor, inferred });
  }
}
export function synthesizeJsDestructuredParamDefaults(
  root: SyntaxNode,
  out: CaptureMatch[],
  bound: ReadonlySet<number>,
  nextIndex: () => number,
): void {
  const emit = createParamFieldEmitter(out, nextIndex);
  for (const params of root.descendantsOfType('formal_parameters')) {
    for (const param of params.namedChildren) {
      const pattern = param && objectPattern(param);
      if (!param || !pattern) continue;
      for (const field of collectObjectPatternFields(pattern)) {
        if (bound.has(field.localNode.id)) continue;
        const inferred = inferredFieldType(field, param.childForFieldName('right'));
        if (inferred) emit(field, inferred);
      }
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
  const safe: Record<string, true> = {};
  for (const access of root.descendantsOfType('member_expression')) {
    if (
      access.children.some((c) => c?.type === 'optional_chain') ||
      access.childForFieldName('object')?.type === 'non_null_expression' ||
      guardedAccess(access)
    ) {
      safe[`${access.startPosition.row + 1}:${access.startPosition.column}`] = true;
    }
  }
  const defaults = parameterDefaultSteps(root);
  if (Object.keys(safe).length || Object.keys(defaults).length)
    recordParamGuards(filePath, safe, defaults);
}

function guardedAccess(access: SyntaxNode): boolean {
  const name = access.childForFieldName('object');
  if (name?.type !== 'identifier') return false;
  // Only a direct consequent: a preceding statement could have reassigned the local.
  let child = access.parent;
  while (
    child?.type === 'call_expression' ||
    child?.type === 'return_statement' ||
    child?.type === 'expression_statement'
  )
    child = child.parent;
  if (child?.type === 'statement_block' && child.namedChildCount === 1) child = child.parent;
  if (child?.type !== 'if_statement') return false;
  const branch = child.childForFieldName('consequence');
  const condition = child.childForFieldName('condition')?.firstNamedChild;
  return (
    !!branch &&
    access.startIndex >= branch.startIndex &&
    access.endIndex <= branch.endIndex &&
    condition?.type === 'identifier' &&
    condition.text === name.text
  );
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
      value?.type === 'object' || newExprConstructorName(value) ? [field.path.length - 1 - i] : [],
    );
    if (steps.length) {
      const { row, column } = field.localNode.startPosition;
      result[`${row + 1}:${column}`] = steps;
    }
  }
}
