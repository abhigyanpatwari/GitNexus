import { unparenthesize } from './tuple-type.js';

/** The written array and optional names still need workspace lookup when they
 * are identifiers. Brackets and the optional suffix are intrinsic syntax. */
export interface SwiftArraySpelling {
  readonly element: string;
  readonly container: string;
  readonly optional: boolean;
  /** An implicitly unwrapped optional is still optional, but can be indexed directly. */
  readonly requiresUnwrap: boolean;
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

/** Suffixes bind more tightly than the return arrow in a function type. */
export function swiftOptionalValueType(text: string): string {
  return hasOuterFunctionArrow(text) ? `(${text})?` : `${text}?`;
}

export function swiftOptionalSpelling(type: string):
  | {
      wrapped: string;
      optional: true;
      implicitlyUnwrapped?: boolean;
      optionalHead?: 'Swift' | 'Optional';
    }
  | undefined {
  const text = type.trim();
  if (hasOuterFunctionArrow(text)) return undefined;
  if (text.endsWith('?') || text.endsWith('!')) {
    return {
      wrapped: text.slice(0, -1).trimEnd(),
      optional: true,
      implicitlyUnwrapped: text.endsWith('!'),
    };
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
  const requiresUnwrap = optional && !wrapper?.implicitlyUnwrapped;
  const optionalHead = wrapper?.optionalHead;
  if (isBracketArray(container)) {
    return {
      container,
      element: container.slice(1, -1).trim(),
      optional,
      requiresUnwrap,
      optionalHead,
    };
  }
  const array = /^(Swift\.)?Array\s*<(.+)>$/s.exec(container);
  if (!array?.[2]) return undefined;
  return {
    container,
    element: array[2].trim(),
    optional,
    requiresUnwrap,
    optionalHead,
    arrayHead: array[1] ? 'Swift' : 'Array',
  };
}

/** A loop can project the element of these standard sequences after
 * workspace lookup. This does not authorize array subscript resolution. */
export function swiftSequenceElement(type: string) {
  const match =
    /^(Swift\.)?(Set|ContiguousArray|ArraySlice)\s*<\s*([\p{L}_][\p{L}\p{M}\p{N}_]*)\s*>$/u.exec(
      type,
    );
  if (!match) return undefined;
  return { head: match[1] ? 'Swift' : match[2], element: match[3] };
}

export function swiftElementProjection(type: string): boolean {
  if (type.endsWith('.forEach')) return !!swiftArraySpelling(type.slice(0, -'.forEach'.length));
  if (!type.endsWith('.Element')) return false;
  const base = type.slice(0, -'.Element'.length);
  return !!swiftArraySpelling(base) || !!swiftSequenceElement(base);
}

function optionalLayers(type: string, head?: SwiftArraySpelling['optionalHead']) {
  let text = unparenthesize(type);
  let depth = 0;
  let required = 0;
  let optionalHead = head;
  for (let layer = swiftOptionalSpelling(text); layer; layer = swiftOptionalSpelling(text)) {
    if (optionalHead && layer.optionalHead && optionalHead !== layer.optionalHead) return;
    optionalHead ??= layer.optionalHead;
    depth++;
    if (!layer.implicitlyUnwrapped) required++;
    text = unparenthesize(layer.wrapped);
  }
  return { text, depth, required, optionalHead };
}

export function swiftUnwrapsMatch(
  { required, depth }: { required: number; depth: number },
  count: number,
): boolean {
  return count >= required && count <= depth;
}

/** Count the container and element layers independently. Both use the same
 * workspace lookup, so decline a mix of qualified and bare wrapper names.
 * A dictionary (null) rules out an array even when its keys are integers. */
export function swiftIndexedArraySpelling(type: string) {
  const outer = optionalLayers(type);
  if (!outer) return;
  const array = swiftArraySpelling(outer.text);
  if (!array) return isBracketArray(outer.text.trim()) === false ? null : undefined;
  const payload = optionalLayers(array.element, outer.optionalHead);
  if (!payload) return;
  return {
    ...array,
    optionalHead: payload.optionalHead,
    optional: outer.depth > 0,
    requiresUnwrap: outer.required > 0,
    depth: outer.depth,
    required: outer.required,
    payload,
  };
}

/** A nominal container supplies its own element type. Only the optional
 * layers on the receiver are known before subscript selection. */
export function swiftBoundIndexSpelling(type: string) {
  const array = swiftIndexedArraySpelling(type);
  if (array !== undefined) return array;
  const outer = optionalLayers(type);
  return outer?.depth ? { ...outer, payload: undefined } : undefined;
}

export function mentionsSwiftTypeParameter(raw: string, names: ReadonlySet<string>): boolean {
  return (
    names.size > 0 &&
    raw.split(/[^\p{ID_Continue}.]+/u).some((part) => names.has(part.split('.')[0] ?? ''))
  );
}
