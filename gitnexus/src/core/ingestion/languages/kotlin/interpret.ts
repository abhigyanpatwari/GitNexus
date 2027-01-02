import type {
  CaptureMatch,
  ParsedImport,
  ParsedTypeBinding,
  Range,
  ScopeId,
  TypeRef,
} from 'gitnexus-shared';
import { syntaxOffsets, withoutTypeComments } from '../../utils/type-parameters.js';
import { canonicalName } from './identifiers.js';
import { kotlinNominalType } from './nullable-heritage.js';

export function interpretKotlinImport(captures: CaptureMatch): ParsedImport | null {
  const kind = captures['@import.kind']?.text;
  const source = captures['@import.source']?.text;
  const name = captures['@import.name']?.text;
  if (kind === undefined || source === undefined) return null;

  switch (kind) {
    case 'named':
      return {
        kind: 'named',
        localName: name ?? source.split('.').pop() ?? source,
        importedName: name ?? source.split('.').pop() ?? source,
        targetRaw: source,
      };
    case 'alias': {
      const alias = captures['@import.alias']?.text;
      if (alias === undefined || name === undefined) return null;
      return {
        kind: 'alias',
        localName: alias,
        importedName: name,
        alias,
        targetRaw: source,
      };
    }
    case 'wildcard':
      return { kind: 'wildcard', targetRaw: source.endsWith('.*') ? source : `${source}.*` };
    default:
      return null;
  }
}

/**
 * Marks a call-return binding whose `@type-binding.type` is a package-qualified
 * callee path (`com.acme.mod.make`), set by the local-assignment synthesis in
 * `captures.ts`. A `@type.` key rather than a `@type-binding.` one, so the
 * scope extractor never weighs it as the match's anchor.
 */
export const KOTLIN_QUALIFIED_CALLEE_TAG = '@type.qualified-callee';

export function interpretKotlinTypeBinding(captures: CaptureMatch): ParsedTypeBinding | null {
  const nameCap = captures['@type-binding.name'];
  const typeCap = captures['@type-binding.type'];
  if (nameCap === undefined || typeCap === undefined) return null;

  // Kept whole: the last segment is the function's name, not a type, and only
  // `resolveQualifiedCallee` can read the path (#3498 follow-up).
  if (captures[KOTLIN_QUALIFIED_CALLEE_TAG] !== undefined) {
    const callee = `${typeCap.text}()`;
    return {
      boundName: nameCap.text,
      rawTypeName: callee,
      // A callee is not a declared type; leave the spelling slot available for
      // the selected producer's return annotation after the chain is followed.
      declaredSpelling: callee,
      source: 'constructor-inferred',
    };
  }

  let source: TypeRef['source'] = 'annotation';
  if (captures['@type-binding.self'] !== undefined) source = 'self';
  else if (captures['@type-binding.parameter'] !== undefined) source = 'parameter-annotation';
  else if (captures['@type-binding.return'] !== undefined) source = 'return-annotation';
  else if (captures['@type-binding.constructor'] !== undefined) source = 'constructor-inferred';

  return {
    boundName: nameCap.text,
    rawTypeName: normalizeKotlinType(typeCap.text),
    source,
  };
}

export function normalizeKotlinType(text: string): string {
  // A binding names the container. Index and iteration routes select its
  // element separately from the written generic arguments.
  let type = text.trim();
  while (type.endsWith('?')) type = type.slice(0, -1).trim();
  const end = classifierEnd(type);
  if (end === undefined) return text.trim();
  // Keep standard map entries distinct from an unrelated class named Entry.
  const name = type
    .slice(0, end)
    .trim()
    .replace(/^kotlin\.collections\./, '');
  if (name === 'Map.Entry' || name === 'MutableMap.MutableEntry') return name;
  return type.slice(type.lastIndexOf('.', end) + 1, end).trim();
}

function classifierEnd(type: string): number | undefined {
  const hasArrow = type.includes('->');
  const hasArguments = type.endsWith('>');
  if (!hasArrow && !hasArguments) return type.length;
  // Only the final classifier's arguments are a suffix. In
  // Outer<A>.Inner<pkg.B> the first '<' still precedes the owner we need.
  let end = type.length;
  let depth = 0;
  for (const i of syntaxOffsets(type)) {
    // A function's return type owns its arguments and nullable suffix.
    // A callback inside a generic argument still belongs to its container.
    if (hasArrow && depth === 0 && type[i] === '(') return;
    if (type[i] === '<') {
      if (depth === 0) end = i;
      depth++;
    } else if (type[i] === '>') depth--;
  }
  // An owner may have callback arguments even when the final class has none.
  return hasArguments ? end : type.length;
}

/**
 * `indexedTypeName` for Kotlin (#4461): the type a container spelling names, so
 * the index step can check whether the program declares that type itself.
 * `List<User>` (or `List<User>?`, or a bare `List`) → `List`; `pkg.List<User>`
 * → `pkg.List`. Undefined for a name qualified by the standard library
 * (`kotlin.List`, `kotlin.collections.List`) — those cannot be taken over.
 */
export function kotlinIndexedTypeName(type: string): string | undefined {
  let container = withoutTypeComments(type).trim();
  while (container.endsWith('?')) container = container.slice(0, -1).trim();
  if (kotlinNominalType(container) === null) return undefined;
  const names = splitKotlinTypePath(container).map(canonicalName);
  if (names.length > 1 && names[0] === 'kotlin') return undefined;
  return names.join('.');
}

/** Read each classifier of a validated nominal path, skipping its type arguments. */
function splitKotlinTypePath(container: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let end: number | undefined;
  let depth = 0;
  for (const i of syntaxOffsets(container)) {
    if (container[i] === '<') {
      if (depth === 0) end = i;
      depth++;
    } else if (container[i] === '>') {
      depth--;
    } else if (depth === 0 && container[i] === '.') {
      parts.push(container.slice(start, end ?? i).trim());
      start = i + 1;
      end = undefined;
    }
  }
  parts.push(container.slice(start, end).trim());
  return parts;
}

/** A type that is spelled in `scope`. */
export function kotlinWrittenType(spelling: string, scope: ScopeId, range: Range): TypeRef {
  return {
    rawName: normalizeKotlinType(spelling),
    declaredSpelling: spelling,
    bindingRange: range,
    declaredAtScope: scope,
    source: 'self',
  };
}
