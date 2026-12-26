/**
 * Capture-match → semantic-shape interpreters for Swift.
 *
 *   - `interpretSwiftImport`      → `ParsedImport`
 *   - `interpretSwiftTypeBinding`  → `ParsedTypeBinding`
 *
 * Import matches arrive pre-decomposed by `emitSwiftScopeCaptures` (one
 * import per match, with synthesized `@import.kind/source/name` markers
 * and an optional `@import.testable` flag). Type-binding matches arrive
 * from the raw query captures — each `@type-binding.*` anchor carries
 * `@type-binding.name` + `@type-binding.type`.
 */

import type { CaptureMatch, ParsedImport, ParsedTypeBinding, TypeRef } from 'gitnexus-shared';
import { swiftIndexedArraySpelling, swiftUnwrapsMatch } from './array-spelling.js';
import { unparenthesize } from './tuple-type.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { canonicalName, SWIFT_TYPE_IDENT } from './identifiers.js';

// ─── interpretImport ──────────────────────────────────────────────────────

export function interpretSwiftImport(captures: CaptureMatch): ParsedImport | null {
  const sourceCap = captures['@import.source'];
  if (sourceCap === undefined) return null;

  const source = sourceCap.text;
  const name = captures['@import.name']?.text ?? source;
  const kindText = captures['@import.kind']?.text;

  if (kindText === 'reexport' || kindText === 'named') {
    return {
      kind: kindText,
      localName: name,
      importedName: name,
      targetRaw: source,
    };
  }

  return {
    kind: 'namespace',
    localName: source,
    importedName: name,
    targetRaw: source,
  };
}

// ─── interpretTypeBinding ─────────────────────────────────────────────────

export function interpretSwiftTypeBinding(captures: CaptureMatch): ParsedTypeBinding | null {
  const nameCap = captures['@type-binding.name'];
  const typeCap = captures['@type-binding.type'];
  if (nameCap === undefined || typeCap === undefined) return null;

  let source: TypeRef['source'] = 'parameter-annotation';
  if (captures['@type-binding.self'] !== undefined) source = 'self';
  else if (captures['@type-binding.constructor'] !== undefined) source = 'constructor-inferred';
  else if (
    captures['@type-binding.annotation'] !== undefined ||
    captures['@type-binding.pattern'] !== undefined
  )
    source = 'annotation';
  else if (captures['@type-binding.alias'] !== undefined) source = 'assignment-inferred';
  else if (captures['@type-binding.return'] !== undefined) source = 'return-annotation';

  // A collection stays a collection at its declaration. Pattern variables carry
  // their own type in the lexical region where the pattern succeeded.
  const preserveArraySugar =
    source === 'annotation' || source === 'parameter-annotation' || source === 'return-annotation';
  const rawType = normalizeSwiftTypeName(typeCap.text, { preserveArraySugar });

  // The written spelling (`Array<User>`) when the binding carries one the type
  // capture does not: `p.type` keeps only `Array`, and the index step reads the element.
  const declaredSpelling = captures['@type-binding.declared-spelling']?.text;
  return {
    boundName: nameCap.text,
    rawTypeName: rawType,
    ...(declaredSpelling === undefined ? {} : { declaredSpelling }),
    source,
  };
}

export function normalizeSwiftTypeName(
  text: string,
  options?: { preserveArraySugar?: boolean },
): string {
  const unwrappedOptional = stripOptional(text.trim());
  const unwrappedArray = options?.preserveArraySugar
    ? unwrappedOptional
    : stripArraySugar(unwrappedOptional);
  return stripQualifier(stripGeneric(unwrappedArray, options?.preserveArraySugar));
}

/**
 * Type-preserving decoration only — used by `stripTypePreservingDecoration`
 * for class lookup and declared-return replay. `User?` / `User!` → `User`.
 * Arrays, generics, and nested `Foo.Bar` are left intact so a binding used
 * for member lookup does not follow the element type or the trailing ident.
 */
export function stripSwiftTypePreservingDecoration(typeName: string): string | undefined {
  const trimmed = typeName.trim();
  if (trimmed.endsWith('?') || trimmed.endsWith('!')) return trimmed.slice(0, -1).trim();
  return undefined;
}

/** `User?` / `User!` → `User`. */
function stripOptional(text: string): string {
  if (text.length > 1 && (text.endsWith('?') || text.endsWith('!')))
    return text.slice(0, -1).trim();
  return text;
}

/** `[User]` → `User` (array sugar). `[K: V]` (dictionary) is left alone —
 *  element semantics aren't unambiguous. */
function stripArraySugar(text: string): string {
  if (text.startsWith('[') && text.endsWith(']') && !text.includes(':')) {
    return text.slice(1, -1).trim();
  }
  return text;
}

/**
 * `elementTypeOf` for Swift: `repos[0]` on `[User]` (or `[User]?` / `[User]!`,
 * indexed through `?[` / `![`) yields `User`. A dictionary (`[K: V]`) is keyed
 * and yields `V?`, so it declines. `Array<User>` (also `Swift.Array<User>`)
 * yields `User`; every other generic declines. A range subscript
 * (`repos[0..<2]`) never reaches here: the chain walker mints no index step for it.
 */
export function swiftElementType(type: string, via: ElementAccessRoute): string | undefined {
  if (via.kind !== 'index') return;
  const array = swiftIndexedArraySpelling(type);
  if (!array) return;
  // Direct bindings are checked during capture. Chained receivers need the
  // declaration found by the fold to check both sides of the subscript.
  if (via.operand?.kind === 'literal') {
    const counts = /^Int:(\d+):(\d+)$/.exec(via.operand.value);
    if (
      !counts ||
      !swiftUnwrapsMatch(array, Number(counts[1])) ||
      !swiftUnwrapsMatch(array.payload, Number(counts[2]))
    )
      return via.rejectOperand?.();
  }
  return array.payload.text;
}

/** A possibly qualified type name, optionally followed by generic arguments. */
const INDEXED_TYPE_SEGMENT = '(?:' + SWIFT_TYPE_IDENT + '|`' + SWIFT_TYPE_IDENT + '`)';
const INDEXED_TYPE_SPELLING = new RegExp(
  String.raw`^(${INDEXED_TYPE_SEGMENT}(?:\.${INDEXED_TYPE_SEGMENT})*)\s*(?:<[\s\S]*>)?$`,
  'u',
);

/**
 * `indexedTypeName` for Swift (#4461): the type a container spelling names, so
 * the index step can check whether the program declares that type itself.
 * `Array<User>` (or `Array<User>?`, or a bare `Array`) → `Array`; `Coll.Array<User>`
 * → `Coll.Array`. Undefined for spellings no declaration can take over: array
 * and dictionary sugar (`[User]`, `[String: User]`), and a name qualified by the
 * standard library module (`Swift.Array<User>`). Names use Swift's Unicode
 * identifier syntax, so `Größe<User>` → `Größe`.
 */
export function swiftIndexedTypeName(type: string): string | undefined {
  // Array identity has already distinguished any shadowing Optional declaration.
  // Read the same nested wrappers as the element lookup before testing the name.
  const array = swiftIndexedArraySpelling(type);
  if (array) return array.arrayHead === 'Array' ? 'Array' : undefined;
  let container = unparenthesize(type);
  while (container.endsWith('?') || container.endsWith('!')) {
    container = unparenthesize(container.slice(0, -1));
  }
  const name = INDEXED_TYPE_SPELLING.exec(container)?.[1]?.split('.').map(canonicalName).join('.');
  if (name === undefined || name.startsWith('Swift.')) return undefined;
  return name;
}

/**
 * Unwrap a single-arg generic collection wrapper — `Array<User>`,
 * `Optional<User>`, `Set<User>` — to its element type. Mirrors C#'s
 * `stripGeneric`. Multi-arg generics (`Dictionary<K, V>`,
 * `Result<T, E>`) are left alone.
 */
function stripGeneric(text: string, optionalOnly = false): string {
  const pattern = optionalOnly
    ? /^(?:[A-Za-z_][A-Za-z0-9_.]*\.)?Optional<([^,<>]+)>$/
    : /^(?:[A-Za-z_][A-Za-z0-9_.]*\.)?(?:Array|Optional|Set|ContiguousArray|ArraySlice)<([^,<>]+)>$/;
  const single = pattern.exec(text);
  if (single !== null) return single[1].trim();
  return text;
}

/** `Foundation.URL` → `URL`. Splits only at depth 0 so `[Models.User]` stays intact. */
function stripQualifier(text: string): string {
  let depth = 0;
  let lastDot = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '[' || ch === '<' || ch === '(') depth++;
    else if (ch === ']' || (ch === '>' && text[i - 1] !== '-') || ch === ')')
      depth = Math.max(0, depth - 1);
    else if (ch === '.' && depth === 0) lastDot = i;
  }
  if (lastDot === -1) return text;
  return text.slice(lastDot + 1);
}
