/** The written array and optional names still need workspace lookup when they
 * are identifiers. Brackets and the optional suffix are intrinsic syntax. */
export interface SwiftArraySpelling {
  readonly element: string;
  readonly container: string;
  readonly optional: boolean;
  readonly arrayHead?: 'Array' | 'Swift';
  readonly optionalHead?: 'Optional' | 'Swift';
}

export function swiftOptionalSpelling(type: string):
  | {
      wrapped: string;
      optional: boolean;
      optionalHead?: 'Swift' | 'Optional';
    }
  | undefined {
  const text = type.trim();
  if (text.endsWith('?') || text.endsWith('!')) {
    return { wrapped: text.slice(0, -1).trimEnd(), optional: text.endsWith('?') };
  }
  const generic = /^(Swift\.)?Optional\s*<(.+)>$/s.exec(text);
  if (!generic?.[2]) return undefined;
  const optionalHead = generic[1] ? 'Swift' : 'Optional';
  return { wrapped: generic[2].trim(), optional: true, optionalHead };
}

export function swiftArraySpelling(type: string): SwiftArraySpelling | undefined {
  const wrapper = swiftOptionalSpelling(type);
  const container = wrapper?.wrapped ?? type.trim();
  const optional = wrapper?.optional ?? false;
  const optionalHead = wrapper?.optionalHead;
  if (container.startsWith('[') && container.endsWith(']') && !container.includes(':')) {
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

export function mentionsSwiftTypeParameter(raw: string, names: ReadonlySet<string>): boolean {
  return (
    names.size > 0 &&
    raw.split(/[^\p{L}\p{N}_.]+/u).some((part) => names.has(part.split('.')[0] ?? ''))
  );
}
