import type { IndexOperand } from 'gitnexus-shared';
import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { swiftWrittenBinding } from './binding-initializer.js';
import {
  swiftBoundIndexSpelling,
  swiftIndexedArraySpelling,
  swiftUnwrapsMatch,
} from './array-spelling.js';
import { declaredName } from './condition-binders.js';
import { derivedPatternType } from './pattern-binding-type.js';

function repeatedPostfix(base: SyntaxNode): number {
  const op = base.nextSibling;
  if (!op || base.endIndex !== op.startIndex || op.endIndex !== op.nextSibling?.startIndex)
    return 0;
  return /^[?!]{2,}$/.test(op.text) ? op.text.length : 0;
}

function elementUnwrapCount(subscript: SyntaxNode): number {
  let count = 0;
  let value = subscript;
  while (value.parent) {
    const parent = value.parent;
    if (parent.type === 'postfix_expression' && parent.lastChild?.text === '!') {
      count++;
    } else if (parent.type !== 'tuple_expression' || parent.childCount !== 3) {
      break;
    }
    value = parent;
  }
  const next = value.nextSibling;
  return count + (next?.type === '?' || next?.type === '!' ? 1 : repeatedPostfix(value));
}

function unwrapsElement(
  subscript: SyntaxNode,
  element: NonNullable<ReturnType<typeof swiftIndexedArraySpelling>>['payload'],
): boolean {
  return swiftUnwrapsMatch(element, elementUnwrapCount(subscript));
}

/** Captured only for a direct integer subscript on an unqualified Optional spelling. */
export interface SwiftNamedOptionalIndex {
  line: number;
  column: number;
  name: string;
  unwrapsContainer: boolean;
}

function allowsBoundIndex(
  subscript: SyntaxNode,
  array: ReturnType<typeof swiftBoundIndexSpelling>,
  unwraps: number,
): boolean {
  if (!array) return array !== null;
  if (!swiftUnwrapsMatch(array, unwraps)) return false;
  return !array.payload || unwrapsElement(subscript, array.payload);
}

function parameterType(subscript: SyntaxNode, name: string): string | undefined {
  for (let fn = subscript.parent; fn; fn = fn.parent) {
    if (fn.type === 'class_declaration' || fn.type === 'protocol_declaration') break;
    if (fn.type !== 'function_declaration' && fn.type !== 'init_declaration') continue;
    const parameter = swiftMethodConfig.extractParameters?.(fn).find((p) => p.name === name);
    if (!parameter) continue;
    const annotation = parameter.rawType ?? '';
    return parameter.isVariadic ? `[${annotation}]` : annotation;
  }
}

/** In a type annotation, ([Guest]) is a grouped array. Never project a
 * component of a tuple such as ([Guest], Int) as the whole binding. */
function writtenIndexType(type: SyntaxNode | null | undefined): string | undefined {
  if (!type) return;
  if (type.type === 'optional_type') {
    const inner = type.childForFieldName('wrapped');
    if (inner) return (writtenIndexType(inner) ?? inner.text) + type.text.slice(inner.text.length);
  }
  if (type.type === 'tuple_type') {
    const items = type.childrenForFieldName('element');
    if (items.length === 1 && items[0].childrenForFieldName('name').length === 1)
      return writtenIndexType(items[0].childForFieldName('name'));
  }
  return type.text;
}

/** Only use a property annotation in the enclosing type. A qualified access
 * through another object needs receiver lookup outside this syntax walk. */
function propertyType(site: SyntaxNode, name: string): string | undefined {
  const owner = site.closest(['class_declaration', 'protocol_declaration']);
  const body = owner?.childForFieldName('body');
  if (!body) return;
  for (const member of body.namedChildren) {
    if (member.type !== 'property_declaration') continue;
    const names = member.childrenForFieldName('name');
    if (names.length !== 1 || names[0].childForFieldName('bound_identifier')?.text !== name)
      continue;
    return writtenIndexType(
      member.namedChildren.find((c) => c.type === 'type_annotation')?.childForFieldName('name'),
    );
  }
}

/** The parser can group x + ys[i] as a subscript on the entire sum.
 * (x + ys)[i] has a tuple_expression base and must stay intact. */
export function swiftAdditiveIndexBase(subscript: SyntaxNode): SyntaxNode | undefined {
  if (
    subscript.type !== 'call_expression' ||
    subscript.lastNamedChild?.firstNamedChild?.firstChild?.text !== '['
  )
    return;
  const sum = subscript.firstNamedChild;
  if (sum?.type !== 'additive_expression') return;
  const right = sum.childForFieldName('rhs');
  return right?.type === 'simple_identifier' ? right : undefined;
}

function subscriptBase(subscript: SyntaxNode) {
  let base = swiftAdditiveIndexBase(subscript) ?? subscript.firstNamedChild;
  let unwraps = subscript.children.filter((c) => c.type === '?' || c.type === '!').length;
  while (base) {
    if (base.type === 'postfix_expression' && base.lastChild?.text === '!') {
      unwraps++;
      base = base.firstNamedChild;
      continue;
    }
    if (base.type !== 'tuple_expression') break;
    const values = base.childrenForFieldName('value');
    if (
      values.length !== 1 ||
      base.childForFieldName('name') ||
      base.children.some((c) => c.type === ',')
    )
      return { base: null, unwraps };
    base = values[0];
  }
  return { base, unwraps };
}

/** The return binding of a unique, parameterless file function can supply
 * the base of make()[i]. Local callables, overloads and methods need dispatch. */
export function swiftArrayCallBase(subscript: SyntaxNode): SyntaxNode | undefined {
  if (
    subscript.type !== 'call_expression' ||
    subscript.lastNamedChild?.firstNamedChild?.firstChild?.text !== '['
  )
    return;
  const { base, unwraps } = subscriptBase(subscript);
  if (base?.type !== 'call_expression' || base.lastNamedChild?.text !== '()') return;
  const name = base.firstNamedChild;
  if (name?.type !== 'simple_identifier' || swiftWrittenBinding(base, name.text)) return;
  const fn = fileFunction(base, name.text);
  if (!fn || fn.children.some((c) => SIGNATURE_CONTEXT.has(c.type))) return;
  const result = swiftMethodConfig.extractReturnType?.(fn);
  const array = result && swiftIndexedArraySpelling(result);
  return array && allowsBoundIndex(subscript, array, unwraps) ? name : undefined;
}

const SIGNATURE_CONTEXT = new Set(['parameter', 'type_parameters', 'throws', 'async', 'modifiers']);

function fileFunction(call: SyntaxNode, name: string): SyntaxNode | undefined {
  for (let node = call.parent; node; node = node.parent) {
    if (node.type === 'class_declaration' || node.type === 'protocol_declaration') return;
    if (node.type !== 'statements' && node.type !== 'source_file') continue;
    const matches = node.namedChildren.filter(
      (c) => c.type === 'function_declaration' && c.childForFieldName('name')?.text === name,
    );
    if (matches.length)
      return node.type === 'source_file' && matches.length === 1 ? matches[0] : undefined;
  }
}

function switchPayload(scope: SyntaxNode, name: string): string | undefined {
  if (scope.type !== 'switch_entry') return;
  const cases = scope.namedChildren.filter((child) => child.type === 'switch_pattern');
  if (cases.length !== 1) return;
  const id = cases[0]
    .descendantsOfType('simple_identifier')
    .find((candidate) => candidate.text === name && declaredName(candidate));
  if (id)
    return derivedPatternType(
      scope,
      id,
      (subject) => swiftWrittenBinding(scope, subject)?.type?.text,
    );
}

function visibleArray(
  site: SyntaxNode,
  base: SyntaxNode,
  spelling: typeof swiftBoundIndexSpelling = swiftIndexedArraySpelling,
) {
  const name = base.text;
  const binding = swiftWrittenBinding(site, name);
  if (!binding) {
    const declared = parameterType(site, name) ?? propertyType(base, name);
    return declared ? spelling(declared) : undefined;
  }
  const local =
    writtenIndexType(binding.type?.syntax) ??
    binding.type?.text ??
    switchPayload(binding.scope, name);
  const array = local ? spelling(local) : undefined;
  if (array) return array;
  // A dictionary or untyped local can hide an array parameter.
  const declared = parameterType(site, name);
  return declared && swiftIndexedArraySpelling(declared) ? null : array;
}

// The parser groups a trailing nil fallback with the right operand. Walk
// only across groups starting at the call, never across a preceding value.
function repeatedLeftOperand(call: SyntaxNode): SyntaxNode | undefined {
  let operand = call;
  while (
    operand.parent?.type === 'nil_coalescing_expression' &&
    operand.parent.startIndex === call.startIndex
  )
    operand = operand.parent;
  const base = operand.previousSibling?.previousSibling;
  return base && repeatedPostfix(base) > 0 ? base : undefined;
}

/** The grammar reads xs[0]!!.f() as two operands of an infix operator.
 * Recover only an adjacent dot call following a known array subscript. */
export function swiftRepeatedElementSubscript(call: SyntaxNode): SyntaxNode | undefined {
  if (call.firstNamedChild?.firstChild?.text !== '.') return;
  const subscript = repeatedLeftOperand(call);
  if (
    subscript?.type !== 'call_expression' ||
    subscript.lastNamedChild?.firstNamedChild?.firstChild?.text !== '['
  )
    return;
  const { base } = subscriptBase(subscript);
  if (base?.type !== 'simple_identifier' || !visibleArray(subscript, base)) return;
  return subscript;
}

/** The Swift grammar parses xs!![0].f() as an infix expression with an
 * array literal on its right. Swift lexes each left-bound '?' as a single
 * postfix token before looking for binary operators. Thus xs??[0] chains
 * twice, while xs ?? [0].f() uses nil coalescing. See repeated-index.swift. */
export function swiftRepeatedIndexBase(literal: SyntaxNode): string | undefined {
  const call = literal.parent?.parent;
  if (call?.type !== 'call_expression' || call.startIndex !== literal.startIndex) return;
  const base = repeatedLeftOperand(call);
  if (base?.type !== 'simple_identifier') return;
  const array = visibleArray(literal, base);
  return array && allowsBoundIndex(literal, array, repeatedPostfix(base)) ? base.text : undefined;
}

/** Optional chaining on the container does not unwrap its element. */
export function swiftOptionalIndexAllowed(
  subscript: SyntaxNode,
  record?: (site: SwiftNamedOptionalIndex) => void,
): boolean {
  return swiftOptionalIndexEvidence(subscript, record) !== false;
}

/** A field or call result may get its array type only during receiver lookup.
 * Keep the integer index's two independent unwrap counts until that step. */
export function swiftOptionalIndexEvidence(
  subscript: SyntaxNode,
  record?: (site: SwiftNamedOptionalIndex) => void,
): boolean | IndexOperand {
  const { base, unwraps } = subscriptBase(subscript);
  if (
    base?.type === 'navigation_expression' &&
    base.childForFieldName('target')?.type === 'self_expression'
  ) {
    const name = base.childForFieldName('suffix')?.childForFieldName('suffix')?.text;
    const property = name && propertyType(base, name);
    if (property) return allowsBoundIndex(subscript, swiftBoundIndexSpelling(property), unwraps);
  }
  if (base?.type !== 'simple_identifier') {
    // In rows[0]?[0] the first step already consumes the element's '?'.
    const previousIndex =
      base?.type === 'call_expression' &&
      base.lastNamedChild?.firstNamedChild?.firstChild?.text === '[';
    return {
      kind: 'literal',
      value: `Int:${previousIndex ? 0 : unwraps}:${elementUnwrapCount(subscript)}`,
    };
  }
  const array = visibleArray(subscript, base, swiftBoundIndexSpelling);
  if (array?.optionalHead === 'Optional' && record) {
    const start = (swiftAdditiveIndexBase(subscript) ?? subscript).startPosition;
    record({
      line: start.row + 1,
      column: start.column,
      name: base.text,
      unwrapsContainer: unwraps > 0,
    });
  }
  return allowsBoundIndex(subscript, array, unwraps);
}
