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

function allowsBoundIndex(subscript: SyntaxNode, name: string, declared: string): boolean {
  const declaredArray = indexedArray(declared);
  if (!declaredArray) return true;
  const binding = swiftWrittenBinding(subscript, name);
  // A shadow whose type cannot be read may be anything, so it is not the parameter's array.
  if (binding && !binding.type) return false;
  const actual = binding?.type?.text;
  const array = actual && actual !== declared ? indexedArray(actual) : declaredArray;
  if (!array) return true;
  if (array === 'nested-optional') return false;
  if (array.optional && !subscript.children.some((c) => c.type === '?' || c.type === '!'))
    return false;
  const element = swiftOptionalSpelling(array.element);
  return (
    !element?.optional ||
    (!swiftOptionalSpelling(element.wrapped)?.optional && unwrapsElement(subscript))
  );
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
    return allowsBoundIndex(subscript, base.text, declared);
  }
  return true;
}
