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
  const direct = swiftArraySpelling(type);
  if (direct) return direct;
  let inner = swiftOptionalSpelling(type);
  while (inner) {
    if (swiftArraySpelling(inner.wrapped)) return 'nested-optional' as const;
    inner = swiftOptionalSpelling(inner.wrapped);
  }
  return undefined;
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
  const declaredArray = indexedArray(declared);
  if (!declaredArray) return true;
  const binding = swiftWrittenBinding(subscript, name);
  // A shadow whose type cannot be read may be anything, so it is not the parameter's array.
  if (binding && !binding.type) return false;
  const actual = binding?.type?.text;
  const array = actual && actual !== declared ? indexedArray(actual) : declaredArray;
  if (!array) return true;
  if (array === 'nested-optional') return false;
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
  if (array.requiresUnwrap && !unwrapsContainer) return false;
  const element = swiftOptionalSpelling(array.element);
  return (
    !element?.optional ||
    (!swiftOptionalSpelling(element.wrapped)?.optional && unwrapsElement(subscript))
  );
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
