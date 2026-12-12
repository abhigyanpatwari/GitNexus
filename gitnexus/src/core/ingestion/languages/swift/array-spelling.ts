/** The written array and optional names still need workspace lookup when they
 * are identifiers. Brackets and the optional suffix are intrinsic syntax. */
export interface SwiftArraySpelling {
  readonly element: string;
  readonly container: string;
  readonly optional: boolean;
  readonly arrayHead?: 'Array' | 'Swift';
  readonly optionalHead?: 'Optional' | 'Swift';
}

/** In () -> T? the suffix belongs to the result. An arrow inside a grouped
 * function, collection or type argument does not determine the outer type. */
function hasOuterFunctionArrow(text: string): boolean {
  if (!text.includes('->')) return false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '>' && text[i - 1] === '-') {
      if (depth === 0) return true;
    } else if (c === '(' || c === '[' || c === '<') depth++;
    else if (c === ')' || c === ']' || c === '>') depth--;
  }
  return false;
}

export function swiftOptionalSpelling(type: string):
  | {
      wrapped: string;
      optional: boolean;
      optionalHead?: 'Swift' | 'Optional';
    }
  | undefined {
  const text = type.trim();
  if (hasOuterFunctionArrow(text)) return undefined;
  if (text.endsWith('?') || text.endsWith('!')) {
    return { wrapped: text.slice(0, -1).trimEnd(), optional: text.endsWith('?') };
  }
  const generic = /^(Swift\.)?Optional\s*<(.+)>$/s.exec(text);
  if (!generic?.[2]) return undefined;
  const optionalHead = generic[1] ? 'Swift' : 'Optional';
  return { wrapped: generic[2].trim(), optional: true, optionalHead };
}

/** `[T]` as a whole. A colon directly inside the outer brackets makes a dictionary
 * (`[K: V]`), and a bracket that closes before the end is only the first of two types
 * (`[A] -> [B]`); a colon in a nested type (`[[K: V]]`, `[(name: A)]`) is part of the element.
 * Return false only for a dictionary and undefined for other spellings. */
function isBracketArray(type: string): boolean | undefined {
  if (!type.startsWith('[') || !type.endsWith(']')) return undefined;
  let depth = 0;
  let closed = false;
  let previous = '';
  for (const char of type) {
    if (closed) return undefined;
    if (char === ':' && depth === 1) return false;
    if (char === '[' || char === '(' || char === '<') depth++;
    // The `>` of `->` does not close an angle bracket.
    else if (char === ']' || char === ')' || (char === '>' && previous !== '-')) depth--;
    closed = depth === 0;
    previous = char;
  }
  return closed || undefined;
}

export function swiftArraySpelling(type: string): SwiftArraySpelling | undefined {
  const wrapper = swiftOptionalSpelling(type);
  const container = wrapper?.wrapped ?? type.trim();
  const optional = wrapper?.optional ?? false;
  const optionalHead = wrapper?.optionalHead;
  if (isBracketArray(container)) {
    return { container, element: container.slice(1, -1).trim(), optional, optionalHead };
  }
  const array = /^(Swift\.)?Array\s*<(.+)>$/s.exec(container);
  if (!array?.[2]) return undefined;
  return {
    container,
    element: array[2].trim(),
    optional,
    optionalHead,
    arrayHead: array[1] ? 'Swift' : 'Array',
  };
}

/** Indexing can explicitly unwrap several layers. Preserve the name used for
 * workspace lookup and decline a mix of qualified and bare wrapper names.
 * A dictionary (null) rules out an array even when its keys are integers. */
export function swiftIndexedArraySpelling(type: string) {
  let text = type;
  let depth = 0;
  let required = 0;
  let optionalHead: SwiftArraySpelling['optionalHead'];
  for (let layer = swiftOptionalSpelling(text); layer; layer = swiftOptionalSpelling(text)) {
    if (optionalHead && layer.optionalHead && optionalHead !== layer.optionalHead) return;
    optionalHead ??= layer.optionalHead;
    depth++;
    if (layer.optional) required++;
    text = layer.wrapped;
  }
  const array = swiftArraySpelling(text);
  if (array) return { ...array, optionalHead, optional: required > 0, depth, required };
  if (isBracketArray(text.trim()) === false) return null;
}

export function mentionsSwiftTypeParameter(raw: string, names: ReadonlySet<string>): boolean {
  return (
    names.size > 0 &&
    raw.split(/[^\p{L}\p{N}_.]+/u).some((part) => names.has(part.split('.')[0] ?? ''))
  );
}
