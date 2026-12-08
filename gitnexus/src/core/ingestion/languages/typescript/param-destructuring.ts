/**
 * Synthesize `@type-binding.*` captures for destructured object parameters
 * (`function f({ address }: User)`, `function f({ address = new Address() })`,
 * `/** @param {User} opts *\/ function f({ address })`) in TypeScript and
 * JavaScript (#1646).
 *
 * Reuses existing `@type-binding.parameter`, `@type-binding.destructured`, and
 * `@type-binding.constructor` captures so `tsBindingScopeFor` places bindings
 * on the `Function` scope and `compound-receiver.ts` resolves nested paths
 * across files without touching shared scope-resolution passes.
 */

import type { CaptureMatch } from 'gitnexus-shared';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { reducesToContainedType } from './interpret.js';

/** Caps pattern recursion so paths stay within `COMPOUND_RECEIVER_MAX_DEPTH` (8). */
const MAX_DESTRUCTURE_DEPTH = 6;
// A colon cannot occur in a source identifier, even via a Unicode escape.
const SYNTHETIC_PARAM_PREFIX = '__destruct_param_:';

const UNINFORMATIVE_DESTRUCTURE_TYPES: ReadonlySet<string> = new Set([
  '',
  'any',
  'unknown',
  'object',
  'Object',
  'never',
  'void',
  'null',
  'undefined',
]);

const NON_OBJECT_UTILITY_RE = /^(?:Partial|Required|Pick|Omit|Record)<.+>$/;
export const JS_IDENT_PART = '[$_\\p{ID_Start}][$\\p{ID_Continue}]*';
const SIMPLE_IDENT_RE = new RegExp(`^${JS_IDENT_PART}$`, 'u');
const DOTTED_IDENT_RE = new RegExp(`^${JS_IDENT_PART}(?:\\.${JS_IDENT_PART})*$`, 'u');

export interface DestructuredParamField {
  readonly path: readonly string[];
  readonly localName: string;
  readonly localNode: SyntaxNode;
  readonly defaultRhsNode: SyntaxNode | null;
}

function isSimplePropName(node: SyntaxNode | null): node is SyntaxNode {
  return (
    node !== null &&
    (node.type === 'property_identifier' || node.type === 'identifier') &&
    SIMPLE_IDENT_RE.test(node.text.trim())
  );
}

function collectPairPatternField(
  pairNode: SyntaxNode,
  depth: number,
  prefix: readonly string[],
  out: DestructuredParamField[],
): void {
  const keyNode = pairNode.childForFieldName('key');
  const valueNode = pairNode.childForFieldName('value');
  if (!isSimplePropName(keyNode) || valueNode === null) return;

  const propName = keyNode.text.trim();
  const isDefault = valueNode.type === 'assignment_pattern';
  const target = isDefault ? valueNode.childForFieldName('left') : valueNode;
  const defaultRhsNode = isDefault ? valueNode.childForFieldName('right') : null;
  if (target === null) return;

  if (target.type === 'identifier') {
    const localName = target.text.trim();
    if (SIMPLE_IDENT_RE.test(localName)) {
      out.push({ path: [...prefix, propName], localName, localNode: target, defaultRhsNode });
    }
  } else if (target.type === 'object_pattern') {
    collectObjectPatternFields(target, depth + 1, [...prefix, propName], out);
  }
}

function collectAssignmentPatternField(
  child: SyntaxNode,
  prefix: readonly string[],
  out: DestructuredParamField[],
): void {
  const left = child.childForFieldName('left');
  if (left?.type !== 'shorthand_property_identifier_pattern') return;
  const name = left.text.trim();
  if (!SIMPLE_IDENT_RE.test(name)) return;
  out.push({
    path: [...prefix, name],
    localName: name,
    localNode: left,
    defaultRhsNode: child.childForFieldName('right'),
  });
}

function collectObjectPatternChild(
  child: SyntaxNode,
  depth: number,
  prefix: readonly string[],
  out: DestructuredParamField[],
): void {
  if (child.type === 'shorthand_property_identifier_pattern') {
    const name = child.text.trim();
    if (SIMPLE_IDENT_RE.test(name)) {
      out.push({
        path: [...prefix, name],
        localName: name,
        localNode: child,
        defaultRhsNode: null,
      });
    }
    return;
  }
  if (child.type === 'object_assignment_pattern') {
    collectAssignmentPatternField(child, prefix, out);
    return;
  }
  if (child.type === 'pair_pattern') {
    collectPairPatternField(child, depth, prefix, out);
  }
}

/** Collect object-pattern leaves recursively up to {@link MAX_DESTRUCTURE_DEPTH}. */
export function collectObjectPatternFields(
  patternNode: SyntaxNode,
  depth = 0,
  prefix: readonly string[] = [],
  out: DestructuredParamField[] = [],
): DestructuredParamField[] {
  if (depth >= MAX_DESTRUCTURE_DEPTH || patternNode.type !== 'object_pattern') return out;

  for (const child of patternNode.namedChildren) {
    if (child !== null) collectObjectPatternChild(child, depth, prefix, out);
  }
  return out;
}

function qualifiedConstructorTarget(ctor: SyntaxNode): string | null {
  if (ctor.type === 'identifier' || ctor.type === 'type_identifier') {
    return SIMPLE_IDENT_RE.test(ctor.text.trim()) ? ctor.text.trim() : null;
  }
  if (ctor.type !== 'member_expression') return null;

  const parts: string[] = [];
  let cur: SyntaxNode | null = ctor;
  while (cur?.type === 'member_expression') {
    const prop = cur.childForFieldName('property');
    if (!isSimplePropName(prop)) return null;
    parts.push(prop.text.trim());
    cur = cur.childForFieldName('object');
  }
  if (cur === null || (cur.type !== 'identifier' && cur.type !== 'type_identifier')) return null;
  parts.push(cur.text.trim());
  return parts.reverse().join('.');
}

/** Return the constructor target name for a `new Class()` expression, or null. */
export function newExprConstructorName(node: SyntaxNode | null): string | null {
  let current = node;
  while (current?.type === 'parenthesized_expression') {
    current = current.namedChildren.find((c) => c !== null && !c.isExtra) ?? null;
  }
  if (current?.type !== 'new_expression') return null;
  const ctor = current.childForFieldName('constructor');
  return ctor === null ? null : qualifiedConstructorTarget(ctor);
}

/**
 * Strip `null` / `undefined` union arms while leaving multi-type unions,
 * intersections, container wrappers, and uninformative types suppressed.
 */
export function normalizeDestructureParamType(rawType: string): string | null {
  const trimmed = rawType.trim().replace(/^[?!]+/, '');
  if (
    UNINFORMATIVE_DESTRUCTURE_TYPES.has(trimmed) ||
    trimmed.includes('=>') ||
    trimmed.includes('&')
  ) {
    return null;
  }

  const nonNull = trimmed
    .split('|')
    .map((p) => p.trim())
    .filter((p) => p !== 'null' && p !== 'undefined' && p !== '');
  if (nonNull.length !== 1) return null;

  const single = nonNull[0];
  if (UNINFORMATIVE_DESTRUCTURE_TYPES.has(single) || NON_OBJECT_UTILITY_RE.test(single))
    return null;

  // Transparent Readonly<T> preserves properties; Promise/Array/Set wrappers do not.
  const readonlyInner = /^Readonly<([^<>]+)>$/.exec(single);
  const candidate = readonlyInner ? readonlyInner[1].trim() : single;
  if (
    UNINFORMATIVE_DESTRUCTURE_TYPES.has(candidate) ||
    reducesToContainedType(candidate) ||
    !DOTTED_IDENT_RE.test(candidate)
  ) {
    return null;
  }
  return candidate;
}

/** Emit a direct `@type-binding.parameter` binding on `Function` scope. */
export function emitDirectParamBinding(
  localName: string,
  typeName: string,
  anchor: SyntaxNode,
  out: CaptureMatch[],
): void {
  out.push({
    '@type-binding.name': syntheticCapture('@type-binding.name', anchor, localName),
    '@type-binding.type': syntheticCapture('@type-binding.type', anchor, typeName),
    '@type-binding.parameter': syntheticCapture('@type-binding.parameter', anchor, '1'),
  });
}

/** Emit the carrier-head binding (`__destruct_param_:<idx> -> carrierType`). */
export function emitCarrierHead(
  paramIndex: number,
  carrierType: string,
  anchor: SyntaxNode,
  isConstructorCarrier: boolean,
  out: CaptureMatch[],
): string {
  const carrierName = `${SYNTHETIC_PARAM_PREFIX}${paramIndex}`;
  out.push({
    '@type-binding.name': syntheticCapture('@type-binding.name', anchor, carrierName),
    '@type-binding.type': syntheticCapture('@type-binding.type', anchor, carrierType),
    '@type-binding.parameter': syntheticCapture('@type-binding.parameter', anchor, '1'),
    ...(isConstructorCarrier
      ? {
          '@type-binding.constructor': syntheticCapture(
            '@type-binding.constructor',
            anchor,
            carrierType,
          ),
        }
      : {}),
  });
  return carrierName;
}

function emitCarrierLeaf(
  field: DestructuredParamField,
  carrierName: string,
  pathOffset: number,
  out: CaptureMatch[],
  boundFieldNodeIds: Set<number>,
): void {
  boundFieldNodeIds.add(field.localNode.id);
  const memberPath = field.path.slice(pathOffset).join('.');
  out.push({
    '@type-binding.name': syntheticCapture('@type-binding.name', field.localNode, field.localName),
    '@type-binding.type': syntheticCapture(
      '@type-binding.type',
      field.localNode,
      `${carrierName}.${memberPath}`,
    ),
    '@type-binding.destructured': syntheticCapture(
      '@type-binding.destructured',
      field.localNode,
      field.localName,
    ),
    '@type-binding.parameter': syntheticCapture('@type-binding.parameter', field.localNode, '1'),
  });
}

/**
 * Emit a synthetic parameter carrier (`__destruct_param_:<index>`) plus
 * `@type-binding.destructured` path bindings for each `field`.
 */
export function emitCarrierGroup(
  fields: readonly DestructuredParamField[],
  pathOffset: number,
  carrierType: string,
  paramAnchor: SyntaxNode,
  paramIndex: number,
  isConstructorCarrier: boolean,
  out: CaptureMatch[],
  boundFieldNodeIds: Set<number>,
): void {
  if (fields.length === 0) return;
  const carrierName = emitCarrierHead(
    paramIndex,
    carrierType,
    paramAnchor,
    isConstructorCarrier,
    out,
  );
  for (const field of fields) {
    emitCarrierLeaf(field, carrierName, pathOffset, out, boundFieldNodeIds);
  }
}

function findObjectTypeMemberType(objectType: SyntaxNode, propName: string): SyntaxNode | null {
  for (const member of objectType.namedChildren) {
    if (member?.type !== 'property_signature') continue;
    const nameNode = member.childForFieldName('name');
    if (!isSimplePropName(nameNode) || nameNode.text.trim() !== propName) continue;
    return member.childForFieldName('type')?.lastNamedChild ?? null;
  }
  return null;
}

function emitIntermediateObjectCarrier(
  field: DestructuredParamField,
  pathIdx: number,
  memberType: SyntaxNode,
  rootObjectType: SyntaxNode,
  carrierCache: Map<string, string>,
  out: CaptureMatch[],
  boundFieldNodeIds: Set<number>,
  nextParamIndex: () => number,
): void {
  const intermediateType = normalizeDestructureParamType(memberType.text);
  if (intermediateType === null) return;

  const prefixKey = `${rootObjectType.id}:${field.path.slice(0, pathIdx + 1).join('.')}`;
  let carrierName = carrierCache.get(prefixKey);
  if (carrierName === undefined) {
    carrierName = emitCarrierHead(nextParamIndex(), intermediateType, memberType, false, out);
    carrierCache.set(prefixKey, carrierName);
  }
  emitCarrierLeaf(field, carrierName, pathIdx + 1, out, boundFieldNodeIds);
}

function bindTsObjectTypeLeaf(
  field: DestructuredParamField,
  memberType: SyntaxNode,
  out: CaptureMatch[],
  boundFieldNodeIds: Set<number>,
): void {
  if (memberType.type === 'object_type') return;
  const normalized = normalizeDestructureParamType(memberType.text);
  if (normalized === null) return;
  boundFieldNodeIds.add(field.localNode.id);
  emitDirectParamBinding(field.localName, normalized, field.localNode, out);
}

function bindTsObjectTypeField(
  field: DestructuredParamField,
  rootObjectType: SyntaxNode,
  carrierCache: Map<string, string>,
  out: CaptureMatch[],
  boundFieldNodeIds: Set<number>,
  nextParamIndex: () => number,
): void {
  let curType: SyntaxNode | null = rootObjectType;
  for (let i = 0; i < field.path.length; i++) {
    if (curType?.type !== 'object_type') return;
    const memberType = findObjectTypeMemberType(curType, field.path[i]);
    if (memberType === null) return;

    if (i === field.path.length - 1) {
      bindTsObjectTypeLeaf(field, memberType, out, boundFieldNodeIds);
      return;
    }
    if (memberType.type === 'object_type') {
      curType = memberType;
      continue;
    }
    emitIntermediateObjectCarrier(
      field,
      i,
      memberType,
      rootObjectType,
      carrierCache,
      out,
      boundFieldNodeIds,
      nextParamIndex,
    );
    return;
  }
}

function emitTsObjectTypeBindings(
  fields: readonly DestructuredParamField[],
  rootObjectType: SyntaxNode,
  out: CaptureMatch[],
  boundFieldNodeIds: Set<number>,
  nextParamIndex: () => number,
): void {
  const carrierCache = new Map<string, string>();
  for (const field of fields) {
    bindTsObjectTypeField(
      field,
      rootObjectType,
      carrierCache,
      out,
      boundFieldNodeIds,
      nextParamIndex,
    );
  }
}

/** Emit constructor bindings for unbound field defaults (`{ address = new Address() }`). */
export function emitDestructuredFieldDefaults(
  fields: readonly DestructuredParamField[],
  boundFieldNodeIds: ReadonlySet<number>,
  out: CaptureMatch[],
): void {
  for (const field of fields) {
    if (boundFieldNodeIds.has(field.localNode.id) || field.defaultRhsNode === null) continue;
    const ctorName = newExprConstructorName(field.defaultRhsNode);
    if (ctorName === null) continue;
    out.push({
      '@type-binding.name': syntheticCapture(
        '@type-binding.name',
        field.localNode,
        field.localName,
      ),
      '@type-binding.type': syntheticCapture('@type-binding.type', field.localNode, ctorName),
      '@type-binding.constructor': syntheticCapture(
        '@type-binding.constructor',
        field.localNode,
        ctorName,
      ),
      '@type-binding.parameter': syntheticCapture('@type-binding.parameter', field.localNode, '1'),
    });
  }
}

function bindTsDestructuredParam(
  param: SyntaxNode,
  fields: readonly DestructuredParamField[],
  out: CaptureMatch[],
  boundFieldNodeIds: Set<number>,
  nextParamIndex: () => number,
): void {
  const typeNode = param.childForFieldName('type')?.lastNamedChild ?? null;
  if (typeNode !== null) {
    if (typeNode.type === 'object_type') {
      emitTsObjectTypeBindings(fields, typeNode, out, boundFieldNodeIds, nextParamIndex);
    } else {
      const carrierType = normalizeDestructureParamType(typeNode.text);
      if (carrierType !== null) {
        emitCarrierGroup(
          fields,
          0,
          carrierType,
          param,
          nextParamIndex(),
          false,
          out,
          boundFieldNodeIds,
        );
      }
    }
    return;
  }

  const outerCtor = newExprConstructorName(param.childForFieldName('value'));
  if (outerCtor !== null) {
    emitCarrierGroup(fields, 0, outerCtor, param, nextParamIndex(), true, out, boundFieldNodeIds);
  }
}

/**
 * Synthesize parameter-destructuring bindings for TypeScript
 * (`required_parameter` / `optional_parameter` with `object_pattern`).
 */
export function synthesizeTsDestructuredParamBindings(root: SyntaxNode, out: CaptureMatch[]): void {
  let paramCounter = 0;
  const nextParamIndex = () => paramCounter++;
  const boundFieldNodeIds = new Set<number>();

  for (const param of root.descendantsOfType(['required_parameter', 'optional_parameter'])) {
    const pattern = param.childForFieldName('pattern');
    if (pattern?.type !== 'object_pattern') continue;
    const fields = collectObjectPatternFields(pattern);
    if (fields.length === 0) continue;

    bindTsDestructuredParam(param, fields, out, boundFieldNodeIds, nextParamIndex);
    emitDestructuredFieldDefaults(fields, boundFieldNodeIds, out);
  }
}

function unwrapJsDestructuredParam(
  param: SyntaxNode,
): { pattern: SyntaxNode; outerDefault: SyntaxNode | null } | null {
  if (param.type === 'object_pattern') return { pattern: param, outerDefault: null };
  if (param.type !== 'assignment_pattern') return null;
  const left = param.childForFieldName('left');
  if (left?.type !== 'object_pattern') return null;
  return { pattern: left, outerDefault: param.childForFieldName('right') };
}

function emitJsParamDefault(
  param: SyntaxNode,
  boundFieldNodeIds: Set<number>,
  out: CaptureMatch[],
  nextParamIndex: () => number,
): void {
  const unwrapped = unwrapJsDestructuredParam(param);
  if (unwrapped === null) return;

  const fields = collectObjectPatternFields(unwrapped.pattern);
  if (fields.length === 0) return;

  const outerCtor = newExprConstructorName(unwrapped.outerDefault);
  if (outerCtor !== null) {
    const unbound = fields.filter((f) => !boundFieldNodeIds.has(f.localNode.id));
    emitCarrierGroup(unbound, 0, outerCtor, param, nextParamIndex(), true, out, boundFieldNodeIds);
  }
  emitDestructuredFieldDefaults(fields, boundFieldNodeIds, out);
}

/**
 * Unwrap JS parameter slots (`object_pattern` or `assignment_pattern` with
 * `object_pattern` LHS) and emit `new Class()` defaults for unbound fields.
 */
export function synthesizeJsDestructuredParamDefaults(
  root: SyntaxNode,
  out: CaptureMatch[],
  alreadyBoundFieldIds: ReadonlySet<number>,
  nextParamIndex: () => number,
): void {
  const boundFieldNodeIds = new Set<number>(alreadyBoundFieldIds);

  for (const formalParams of root.descendantsOfType('formal_parameters')) {
    for (const param of formalParams.namedChildren) {
      if (param !== null) emitJsParamDefault(param, boundFieldNodeIds, out, nextParamIndex);
    }
  }
}
