import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { swiftWrittenBinding } from './binding-initializer.js';
import { swiftIndexedArraySpelling, swiftOptionalSpelling } from './array-spelling.js';

function unwrapsElement(subscript: SyntaxNode): boolean {
  const next = subscript.nextSibling;
  const parent = subscript.parent;
  return (
    next?.type === '?' ||
    next?.type === '!' ||
    (parent?.type === 'postfix_expression' && parent.lastChild?.text === '!')
  );
}

function allowsBoundIndex(
  subscript: SyntaxNode,
  array: ReturnType<typeof swiftIndexedArraySpelling>,
  unwraps: number,
): boolean {
  if (!array) return true;
  if (unwraps < array.required || unwraps > array.depth) return false;
  const element = swiftOptionalSpelling(array.element);
  return (
    !element?.optional ||
    (!swiftOptionalSpelling(element.wrapped)?.optional && unwrapsElement(subscript))
  );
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

function subscriptBase(subscript: SyntaxNode) {
  let base = subscript.firstNamedChild;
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

function visibleArray(site: SyntaxNode, base: SyntaxNode) {
  const name = base.text;
  const binding = swiftWrittenBinding(site, name);
  const declared = parameterType(site, name);
  const local = writtenIndexType(binding?.type?.syntax) ?? binding?.type?.text;
  const actual = binding ? local : (declared ?? propertyType(base, name));
  const array = actual ? swiftIndexedArraySpelling(actual) : undefined;
  // A dictionary or untyped local can hide an array parameter.
  if (!array && binding && declared && swiftIndexedArraySpelling(declared)) return null;
  return array;
}

/** The Swift grammar parses xs!![0].f() as an infix expression with an
 * array literal on its right. Swift lexes each left-bound '?' as a single
 * postfix token before looking for binary operators. Thus xs??[0] chains
 * twice, while xs ?? [0].f() uses nil coalescing. See repeated-index.swift. */
export function swiftRepeatedIndexBase(literal: SyntaxNode): string | undefined {
  const call = literal.parent?.parent;
  if (call?.type !== 'call_expression' || call.startIndex !== literal.startIndex) return;
  // With a trailing fallback (`xs??[0].f() ?? value`), the grammar groups
  // the literal-based call and its fallback as a single right operand.
  let operand = call;
  while (
    operand.parent?.type === 'nil_coalescing_expression' &&
    operand.parent.startIndex === literal.startIndex
  )
    operand = operand.parent;
  const operator = operand.previousSibling;
  const base = operator?.previousSibling;
  if (!operator || base?.type !== 'simple_identifier' || !/^[?!]{2,}$/.test(operator.text)) return;
  if (base.endIndex !== operator.startIndex || operator.endIndex !== literal.startIndex) return;
  const array = visibleArray(literal, base);
  return array && allowsBoundIndex(literal, array, operator.text.length) ? base.text : undefined;
}

/** Optional chaining on the container does not unwrap its element. */
export function swiftOptionalIndexAllowed(subscript: SyntaxNode): boolean {
  const { base, unwraps } = subscriptBase(subscript);
  if (
    base?.type === 'navigation_expression' &&
    base.childForFieldName('target')?.type === 'self_expression'
  ) {
    const name = base.childForFieldName('suffix')?.childForFieldName('suffix')?.text;
    const property = name && propertyType(base, name);
    return !property || allowsBoundIndex(subscript, swiftIndexedArraySpelling(property), unwraps);
  }
  if (base?.type !== 'simple_identifier') return true;
  const array = visibleArray(subscript, base);
  return array !== null && allowsBoundIndex(subscript, array, unwraps);
}
