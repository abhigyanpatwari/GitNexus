import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { swiftWrittenBinding } from './binding-initializer.js';
import { swiftArraySpelling, swiftOptionalSpelling } from './array-spelling.js';

function unwrapsElement(subscript: SyntaxNode): boolean {
  const next = subscript.nextSibling;
  const parent = subscript.parent;
  return (
    next?.type === '?' ||
    next?.type === '!' ||
    (parent?.type === 'postfix_expression' && parent.lastChild?.text === '!')
  );
}

// The subscript capture can carry a single unwrap token. A further optional layer
// requires another unwrap before the array can supply an element.
function indexedArray(type: string) {
  // swiftArraySpelling already accepts a single wrapper, e.g. [Item]? or
  // Optional<Array<Item>>. Only a second wrapper needs the refusal below.
  const direct = swiftArraySpelling(type);
  if (direct) return direct;
  let inner = swiftOptionalSpelling(type);
  while (inner) {
    if (swiftArraySpelling(inner.wrapped)) return 'nested-optional' as const;
    inner = swiftOptionalSpelling(inner.wrapped);
  }
  return undefined;
}

function allowsBoundIndex(subscript: SyntaxNode, array: ReturnType<typeof indexedArray>): boolean {
  if (!array) return true;
  if (array === 'nested-optional') return false;
  const base = subscript.firstNamedChild;
  const forced = base?.type === 'postfix_expression' && base.lastChild?.text === '!';
  if (
    array.optional &&
    !forced &&
    !subscript.children.some((c) => c.type === '?' || c.type === '!')
  )
    return false;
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

function subscriptBase(subscript: SyntaxNode): SyntaxNode | null {
  let base = subscript.firstNamedChild;
  if (base?.type === 'postfix_expression' && base.lastChild?.text === '!')
    base = base.firstNamedChild;
  while (base?.type === 'tuple_expression') {
    const values = base.childrenForFieldName('value');
    if (
      values.length !== 1 ||
      base.childForFieldName('name') ||
      base.children.some((c) => c.type === ',')
    )
      return null;
    base = values[0];
  }
  return base;
}

/** Optional chaining on the container does not unwrap its element. */
export function swiftOptionalIndexAllowed(subscript: SyntaxNode): boolean {
  const base = subscriptBase(subscript);
  if (
    base?.type === 'navigation_expression' &&
    base.childForFieldName('target')?.type === 'self_expression'
  ) {
    const name = base.childForFieldName('suffix')?.childForFieldName('suffix')?.text;
    const property = name && propertyType(base, name);
    return !property || allowsBoundIndex(subscript, indexedArray(property));
  }
  if (base?.type !== 'simple_identifier') return true;
  const name = base.text;
  const binding = swiftWrittenBinding(subscript, name);
  const declared = parameterType(subscript, name);
  const local = writtenIndexType(binding?.type?.syntax) ?? binding?.type?.text;
  const actual = binding ? local : (declared ?? propertyType(base, name));
  const array = actual ? indexedArray(actual) : undefined;
  // A dictionary or an untyped local can hide the parameter without supplying
  // any of the array evidence its declaration would have contributed.
  if (!array && binding && declared && indexedArray(declared)) return false;
  return allowsBoundIndex(subscript, array);
}
