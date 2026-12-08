import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { swiftWrittenBinding } from './binding-initializer.js';
import { swiftArraySpelling, swiftOptionalSpelling } from './array-spelling.js';

const CONDITION_BINDING_NODE_TYPES = new Set([
  'if_statement',
  'guard_statement',
  'while_statement',
]);

/**
 * `if let x = x`, `guard var x = x` and the shorthand `if let x` unwrap the same value
 * under the same name, so an array's element type is unchanged. The condition list is
 * flat: `bound_identifier`, then `=` and the initializer, or the next `,` / `{` / `else`;
 * a `: Type` annotation counts as another binding.
 */
export function isSameNameOptionalBinding(bound: SyntaxNode): boolean {
  if (bound.parent === null || !CONDITION_BINDING_NODE_TYPES.has(bound.parent.type)) return false;
  const previous = bound.previousSibling;
  if (previous?.type !== 'value_binding_pattern' || previous.previousSibling?.type === 'case')
    return false;
  const next = bound.nextSibling;
  if (next?.type === '=') {
    const initializer = next.nextSibling;
    return initializer?.type === 'simple_identifier' && initializer.text === bound.text;
  }
  // Shorthand: nothing but `,` / `{` / `else` follows. A typed binding may change the type.
  return next?.type === ',' || next?.type === '{' || next?.type === 'else';
}

function inLaterCondition(node: SyntaxNode, name: string): boolean {
  const parent = node.parent;
  if (!parent || !CONDITION_BINDING_NODE_TYPES.has(parent.type)) return false;
  const end = parent.children.find((child) => child.type === '{' || child.type === 'else');
  if (!end || node.startIndex >= end.startIndex) return false;
  return parent
    .childrenForFieldName('bound_identifier')
    .some(
      (bound) =>
        bound.text === name &&
        isSameNameOptionalBinding(bound) &&
        parent.children.some(
          (child) =>
            child.type === ',' &&
            child.startIndex >= bound.endIndex &&
            child.endIndex <= node.startIndex,
        ),
    );
}

function rebinds(stmt: SyntaxNode, name: string): boolean {
  return stmt
    .childrenForFieldName('bound_identifier')
    .some((id) => id.text === name && isSameNameOptionalBinding(id));
}

function unwrapsBefore(node: SyntaxNode, name: string): boolean | undefined {
  if (node.parent?.type !== 'statements') return undefined;
  for (let prev = node.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
    if (prev.type === 'guard_statement' && rebinds(prev, name)) return true;
    if (
      prev.type === 'property_declaration' &&
      prev.childForFieldName('name')?.childForFieldName('bound_identifier')?.text === name
    ) {
      // An earlier guard applies to the old binding.
      return false;
    }
  }
  return undefined;
}

/** The successful if/while arm and a guard continuation have separate scopes. */
function isUnwrappedAt(site: SyntaxNode, name: string, fn: SyntaxNode): boolean {
  for (let node: SyntaxNode | null = site; node && node.id !== fn.id; node = node.parent) {
    if (inLaterCondition(node, name)) return true;
    const previous = unwrapsBefore(node, name);
    if (previous !== undefined) return previous;
    const parent: SyntaxNode | null = node.parent;
    if (node.type !== 'statements' || !parent || parent.type === 'guard_statement') continue;
    if (
      CONDITION_BINDING_NODE_TYPES.has(parent.type) &&
      parent.namedChildren.find((c) => c.type === 'statements')?.id === node.id &&
      rebinds(parent, name)
    )
      return true;
  }
  return false;
}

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
  name: string,
  declared: string,
  fn: SyntaxNode,
): boolean {
  if (!swiftArraySpelling(declared)) return true;
  const binding = swiftWrittenBinding(subscript, name);
  const array = swiftArraySpelling(binding ? (binding.type?.text ?? '') : declared);
  if (!array) return true;
  if (
    array.optional &&
    !subscript.children.some((c) => c.type === '?' || c.type === '!') &&
    !isUnwrappedAt(subscript, name, binding?.scope ?? fn)
  )
    return false;
  return !swiftOptionalSpelling(array.element)?.optional || unwrapsElement(subscript);
}

/** A named Array parameter can supply new element evidence only across a
 * valid access. Optional chaining on the container does not unwrap its element. */
export function swiftOptionalIndexAllowed(subscript: SyntaxNode): boolean {
  const base = subscript.firstNamedChild;
  if (base?.type !== 'simple_identifier') return true;
  for (let fn = subscript.parent; fn; fn = fn.parent) {
    if (fn.type !== 'function_declaration' && fn.type !== 'init_declaration') continue;
    const parameter = swiftMethodConfig.extractParameters?.(fn).find((p) => p.name === base.text);
    if (!parameter) continue;
    const annotation = parameter.rawType ?? '';
    const declared = parameter.isVariadic ? `[${annotation}]` : annotation;
    return allowsBoundIndex(subscript, base.text, declared, fn);
  }
  return true;
}
