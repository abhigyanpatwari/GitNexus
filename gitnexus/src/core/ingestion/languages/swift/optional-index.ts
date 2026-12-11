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

/** Captured only for a direct integer subscript on an unqualified Optional spelling. */
export interface SwiftNamedOptionalIndex {
  line: number;
  column: number;
  name: string;
  unwrapsContainer: boolean;
}

function allowsBoundIndex(
  subscript: SyntaxNode,
  name: string,
  declared: string,
  record?: (site: SwiftNamedOptionalIndex) => void,
): boolean {
  if (!swiftArraySpelling(declared)) return true;
  const binding = swiftWrittenBinding(subscript, name);
  // A shadow whose type cannot be read may be anything, so it is not the parameter's array.
  if (binding && !binding.type) return false;
  const array = swiftArraySpelling(binding?.type?.text ?? declared);
  if (!array) return true;
  const unwrapsContainer = subscript.children.some(
    (child) => child.type === '?' || child.type === '!',
  );
  if (array.optionalHead === 'Optional' && record) {
    record({
      line: subscript.startPosition.row + 1,
      column: subscript.startPosition.column,
      name,
      unwrapsContainer,
    });
  }
  if (array.optional && !unwrapsContainer) return false;
  return !swiftOptionalSpelling(array.element)?.optional || unwrapsElement(subscript);
}

/** A named Array parameter can supply new element evidence only across a
 * valid access. Optional chaining on the container does not unwrap its element. */
export function swiftOptionalIndexAllowed(
  subscript: SyntaxNode,
  record?: (site: SwiftNamedOptionalIndex) => void,
): boolean {
  let base = subscript.firstNamedChild;
  while (base?.type === 'tuple_expression') {
    const values = base.childrenForFieldName('value');
    if (
      values.length !== 1 ||
      base.childForFieldName('name') ||
      base.children.some((c) => c.type === ',')
    )
      return true;
    base = values[0] ?? null;
  }
  if (base?.type !== 'simple_identifier') return true;
  const name = base.text;
  for (let fn = subscript.parent; fn; fn = fn.parent) {
    if (fn.type !== 'function_declaration' && fn.type !== 'init_declaration') continue;
    const parameter = swiftMethodConfig.extractParameters?.(fn).find((p) => p.name === name);
    if (!parameter) continue;
    const annotation = parameter.rawType ?? '';
    const declared = parameter.isVariadic ? `[${annotation}]` : annotation;
    return allowsBoundIndex(subscript, name, declared, record);
  }
  return true;
}
