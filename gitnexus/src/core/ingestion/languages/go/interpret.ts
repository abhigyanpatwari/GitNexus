import type { CaptureMatch, ParsedImport, ParsedTypeBinding, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  moduleScopeIdOf,
  resolveClassBindingForName,
} from '../../scope-resolution/scope/walkers.js';
import { goIsNamespaceMemberVisible } from './namespace-member-visibility.js';
import type { GoInitializerType } from './initializer-values.js';
import { splitTopLevelGoList } from './generic-type-parameters.js';
import { goLiteralEnd, isGoLiteralDelimiter } from './type-literals.js';

export function interpretGoImport(captures: CaptureMatch): ParsedImport | null {
  const kind = captures['@import.kind']?.text;
  const source = captures['@import.source']?.text;
  const name = captures['@import.name']?.text;
  const alias = captures['@import.alias']?.text;
  if (kind === undefined || source === undefined) return null;

  if (kind === 'dot') return { kind: 'wildcard', targetRaw: source };
  if (kind === 'alias') {
    if (alias === undefined || name === undefined) return null;
    return { kind: 'namespace', localName: alias, importedName: name, targetRaw: source };
  }
  if (kind === 'namespace') {
    if (name === undefined) return null;
    return {
      kind: 'namespace',
      localName: name,
      importedName: name,
      targetRaw: source,
      implicitLocalName: true,
    };
  }
  return null;
}

export function interpretGoTypeBinding(captures: CaptureMatch): ParsedTypeBinding | null {
  const name = captures['@type-binding.name']?.text;
  const written = captures['@type-binding.type']?.text;
  if (name === undefined || written === undefined) return null;
  // Read, and kept, in gofmt's spacing; see `canonicalGoTypeSpelling`.
  const type = canonicalGoTypeSpelling(written);

  let source: TypeRef['source'] = 'annotation';
  let normalizedType: string;
  if (captures['@type-binding.self'] !== undefined) {
    source = 'self';
    // Preserve pointer shape on receiver self-bindings (`*T` vs `T`).
    // Method-owner enrichment consumes that raw shape to stamp `goReceiverKind`
    // on each method. Since #2813 that stamp is metadata, NOT a filter:
    // structural interface satisfaction counts pointer-receiver methods, because
    // `*T`'s method set is what an interface-typed field actually holds. The
    // preserved distinction is the hook a future value/pointer-aware model would
    // read — do not reintroduce it as an exclusion.
    normalizedType = type.trim();
  } else if (captures['@type-binding.constructor'] !== undefined) {
    source = 'constructor-inferred';
    normalizedType = normalizeGoTypeName(type);
  } else if (captures['@type-binding.call-return'] !== undefined) {
    source = 'constructor-inferred';
    normalizedType = normalizeGoTypeName(type);
  } else if (captures['@type-binding.assertion'] !== undefined) {
    source = 'annotation';
    normalizedType = normalizeGoTypeName(type);
  } else if (captures['@type-binding.new'] !== undefined) {
    source = 'constructor-inferred';
    normalizedType = normalizeGoTypeName(type);
  } else if (captures['@type-binding.field'] !== undefined) {
    source = 'assignment-inferred';
    normalizedType = normalizeGoTypeName(type);
  } else if (captures['@type-binding.index'] !== undefined) {
    source = 'constructor-inferred';
    normalizedType = normalizeGoTypeName(type);
  } else if (captures['@type-binding.multi-assign'] !== undefined) {
    source = 'constructor-inferred';
    normalizedType = normalizeGoTypeName(type);
  } else if (captures['@type-binding.make'] !== undefined) {
    source = 'constructor-inferred';
    normalizedType = normalizeGoTypeName(type);
  } else if (captures['@type-binding.return'] !== undefined) {
    // Preserve dotted names for cross-package return-type chains.
    source = 'return-annotation';
    normalizedType = normalizeGoReturnType(type);
  } else if (captures['@type-binding.alias'] !== undefined) {
    source = 'assignment-inferred';
    normalizedType = normalizeGoTypeName(type);
  } else if (captures['@type-binding.assignment'] !== undefined) {
    source = 'assignment-inferred';
    normalizedType = normalizeGoTypeName(type);
  } else if (captures['@type-binding.parameter'] !== undefined) {
    source = 'parameter-annotation';
    normalizedType = normalizeGoTypeName(type);
  } else {
    normalizedType = normalizeGoTypeName(type);
  }

  return {
    boundName: name,
    rawTypeName: normalizedType,
    ...(type === written.trim() ? {} : { declaredSpelling: type }),
    source,
  };
}

// A character of an identifier. Reads go by UTF-16 unit, so half of a
// supplementary letter (`𐐀`) counts too: outside strings, which the reads
// skip, Go allows such a character only in an identifier.
const GO_WORD_CHAR_RE = /[\p{L}\p{Nd}_\uD800-\uDFFF]/u;
const GO_SPACE_RE = /\s/;

/** `text` ends with the keyword `keyword`, not with a longer identifier. */
function endsWithGoKeyword(text: string, keyword: string): boolean {
  return (
    text.endsWith(keyword) && !GO_WORD_CHAR_RE.test(text.charAt(text.length - keyword.length - 1))
  );
}

/**
 * Whether gofmt puts a space where the source has whitespace, between `before`
 * (the last characters written) and `after` (the next ones). Never inside
 * brackets or parentheses, after a `*` or a `]`, around a qualifier's `.`,
 * before a `,`, between `map`, `func`, `struct` or `interface` and what opens
 * it, or between a channel keyword and its arrow. Nor before a type's
 * arguments (`Box [int]`); inside a signature or struct (`depth > 0`) a name
 * may come before an array or slice type (`a []T`). One space
 * everywhere else: between two words, after a `,`, `;` or `)`, inside a
 * struct's braces, after a channel keyword.
 */
function gofmtKeepsSpace(
  before: string,
  text: string,
  at: number,
  depth: number,
  endsWithTypeArguments: (index: number) => boolean,
): boolean {
  const last = before.charAt(before.length - 1);
  const next = text.charAt(at);
  if (last === '' || next === '') return false;
  if (next === '}') return !'[({'.includes(last);
  if ('[(*.]'.includes(last) || ']),;{'.includes(next)) return false;
  if (next === '.') return text.startsWith('...', at);
  if (next === '[') {
    return spaceBeforeGoBracket(before, depth, at, endsWithTypeArguments);
  }
  if (next === '(') return !endsWithGoKeyword(before, 'func');
  if (before.endsWith('<-') && !before.endsWith('chan<-')) {
    return !(text.startsWith('chan', at) && !GO_WORD_CHAR_RE.test(text.charAt(at + 4)));
  }
  return !(next === '<' && endsWithGoKeyword(before, 'chan') && !before.endsWith('<-chan'));
}

function spaceBeforeGoBracket(
  before: string,
  depth: number,
  at: number,
  endsWithTypeArguments: (index: number) => boolean,
): boolean {
  if (endsWithGoKeyword(before, 'chan')) return true;
  if (endsWithGoKeyword(before, 'map')) return false;
  if (!GO_WORD_CHAR_RE.test(before.at(-1) ?? '')) return true;
  // In a signature, an element type follows the brackets in `a [N]T` but
  // the type ends at the closing bracket in `a Box[T]`.
  return depth > 0 && !endsWithTypeArguments(at);
}

const GO_TYPE_LIST_ENDS = new Set([',', ')', ']', '}', ';', '']);

/** Opening brackets whose matching close ends a parameter, field or type. */
function goTypeArgumentBrackets(text: string): Set<number> {
  const openings: number[] = [];
  const result = new Set<number>();
  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);
    if (isGoLiteralDelimiter(char)) {
      index = goLiteralEnd(text, index);
    } else if (char === '[') {
      openings.push(index);
    } else if (char === ']') {
      const start = openings.pop();
      const next = nextGoToken(text, index + 1);
      if (start !== undefined && GO_TYPE_LIST_ENDS.has(text.charAt(next))) result.add(start);
    }
  }
  return result;
}

function nextGoToken(text: string, index: number): number {
  while (index < text.length && GO_SPACE_RE.test(text.charAt(index))) index++;
  return index;
}

function goSignatureDepth(depth: number, char: string): number {
  if (char === '(' || char === '{') return depth + 1;
  if ((char === ')' || char === '}') && depth > 0) return depth - 1;
  return depth;
}

function needsGoChannelSpace(tail: string, next: string): boolean {
  if (next === '' || GO_SPACE_RE.test(next)) return false;
  if (tail.endsWith('chan<-')) return endsWithGoKeyword(tail.slice(0, -2), 'chan');
  return endsWithGoKeyword(tail, 'chan') && '*[('.includes(next);
}

/**
 * `text` in gofmt's spacing (#4483). Go allows whitespace between any two
 * tokens, but the map, slice, channel, func and qualifier matchers here and in
 * `range-binding.ts` read the spellings gofmt writes: `map [K]V` was no map to
 * them. So a type binding's spelling is put in that form once, where it
 * enters: the whitespace gofmt never writes goes (`map [K] V` reads `map[K]V`,
 * `[ ]T` reads `[]T`, `<- chan T` reads `<-chan T`, `* pkg . T` reads
 * `*pkg.T`), any other run of whitespace becomes one space, and a channel
 * keyword gets the space gofmt puts before its element (`chan<-T` reads
 * `chan<- T`). A spelling gofmt wrote comes back unchanged.
 */
export function canonicalGoTypeSpelling(text: string): string {
  const source = text.trim();
  if (!/\s|chan/.test(source)) return source;
  const out: string[] = [];
  // The last characters written: enough to read `chan<-` and what precedes it.
  let tail = '';
  const write = (chunk: string): void => {
    out.push(chunk);
    tail = (tail + chunk).slice(-8);
  };
  // Most spellings have no ambiguous spaced brackets. Match them once on demand.
  let brackets: Set<number> | undefined;
  const endsWithTypeArguments = (index: number): boolean => {
    brackets ??= goTypeArgumentBrackets(source);
    return brackets.has(index);
  };
  let depth = 0;
  for (let index = 0; index < source.length; index++) {
    const char = source.charAt(index);
    if (isGoLiteralDelimiter(char)) {
      const end = goLiteralEnd(source, index);
      write(source.slice(index, end + 1));
      index = end;
      continue;
    }
    if (GO_SPACE_RE.test(char)) {
      const end = nextGoToken(source, index + 1);
      if (gofmtKeepsSpace(tail, source, end, depth, endsWithTypeArguments)) write(' ');
      index = end - 1;
      continue;
    }
    depth = goSignatureDepth(depth, char);
    write(char);
    if (needsGoChannelSpace(tail, source.charAt(index + 1))) write(' ');
  }
  return out.join('');
}

/**
 * The value of a `map[K]V` spelling: what follows the key's closing `]`. It may
 * span lines: a raw string in an array length (`[len(\`a<newline>b\`)]T`) is
 * kept as written.
 */
const GO_MAP_VALUE_RE = /^\s*([\s\S]+)$/;

/**
 * The key and value spellings of a `map[K]V` spelling, trimmed, or `undefined`
 * when `text` is not one. The key ends at the `]` that balances `map[`, so a
 * key that is itself bracketed (`map[Box[int]]V`, `map[[2]int]V`) keeps its
 * brackets and the value stays `V`. Held in one place so the capture-side
 * normalizers, the resolver's element-type hook and the range-variable typing
 * cannot drift on what counts as a map spelling.
 */
export function goMapTypeParts(
  text: string,
): { readonly key: string; readonly value: string } | undefined {
  if (!text.startsWith('map[')) return undefined;
  let depth = 0;
  for (let index = 3; index < text.length; index++) {
    const char = text[index];
    if (isGoLiteralDelimiter(char)) {
      index = goLiteralEnd(text, index);
      if (index >= text.length) return undefined;
      continue;
    }
    if (char === '[') depth++;
    else if (char === ']' && --depth === 0) {
      const key = text.slice(4, index);
      const value = GO_MAP_VALUE_RE.exec(text.slice(index + 1));
      if (key.length === 0 || value === null) return undefined;
      return { key: key.trim(), value: value[1].trim() };
    }
  }
  return undefined;
}

/** `map[K]V` → `V`, trimmed. `undefined` when `text` is not a map spelling. */
export function goMapValueType(text: string): string | undefined {
  return goMapTypeParts(text)?.value;
}

export function normalizeGoTypeName(text: string): string {
  let t = text.trim();
  t = stripGoOuterTypePrefixes(t);
  const mapValue = goMapValueType(t);
  if (mapValue !== undefined) t = mapValue;
  t = stripGoOuterTypePrefixes(t.replace(/^(?:<-)?chan(?:<-)?\s+/, ''));
  if (t.startsWith('func(')) {
    const retMatch = t.match(/^func\([^)]*\)\s*(.*)$/);
    if (retMatch) t = retMatch[1].trim();
  }
  const dot = t.lastIndexOf('.');
  if (dot !== -1) t = t.slice(dot + 1);
  const bracket = t.indexOf('[');
  if (bracket !== -1) t = t.slice(0, bracket);
  return t;
}

/**
 * Like `normalizeGoTypeName` but preserves dotted package-prefix
 * (`models.User` stays `models.User`). Used for return-type
 * annotations so cross-package type chains can resolve through
 * QualifiedNameIndex (which carries `pkg.Type` entries).
 */
export function normalizeGoReturnType(text: string): string {
  let t = text.trim();
  // Multi-return syntax: (*T, error) → extract first type. Handles
  // the common Go pattern where functions return (value, error).
  if (t.startsWith('(') && t.endsWith(')') && t.includes(',')) {
    const slots = splitTopLevelGoList(t.slice(1, -1));
    if (slots.length > 1) t = slots[0] ?? t;
  }
  t = stripGoOuterTypePrefixes(t);
  const mapValue = goMapValueType(t);
  if (mapValue !== undefined) t = mapValue;
  t = stripGoOuterTypePrefixes(t.replace(/^(?:<-)?chan(?:<-)?\s+/, ''));
  if (t.startsWith('func(')) {
    const retMatch = t.match(/^func\([^)]*\)\s*(.*)$/);
    if (retMatch) t = retMatch[1].trim();
  }
  // Preserve dotted qualified names for cross-package resolution.
  const bracket = t.indexOf('[');
  if (bracket !== -1) t = t.slice(0, bracket);
  return t;
}

/** `pkg.Type` and nothing else: one qualifier, both halves Go identifiers
 *  (letters per the spec, so Unicode, not just ASCII). */
const GO_QUALIFIED_TYPE_NAME_RE = /^[\p{L}_][\p{L}\p{Nd}_]*\.[\p{L}_][\p{L}\p{Nd}_]*$/u;

const GO_UNNAMED_CONTAINER_TYPE = /^(?:\*\s*)*(?:\[|map\[|(?:<-)?chan(?:<-)?\s|func\()/;

/** An unnamed container has no methods. A selector may use the element or
 * result only after the expression indexes, ranges or calls that container. */
export function isGoUnnamedContainerType(spelling: string): boolean {
  return GO_UNNAMED_CONTAINER_TYPE.test(spelling);
}

function qualifiedStructPointer(
  ref: TypeRef,
  spelling: string,
  scopes: ScopeResolutionIndexes,
): string | null {
  const declaration = moduleScopeIdOf(ref.declaredAtScope, scopes) ?? ref.declaredAtScope;
  const owner = resolveClassBindingForName(declaration, spelling, scopes, undefined, {
    position: ref.lookupPosition,
    purpose: 'type',
    uniqueQualifiedNameFallback: false,
    namespaceMemberVisible: (member) => goIsNamespaceMemberVisible({ member }),
  });
  // A single pointer to a struct shares its methods. A pointer to an interface
  // has an empty method set and the projected expression must stay unresolved.
  return owner?.type === 'Struct' ? spelling : null;
}

/** Refuse an unnamed container as a method owner, or recover the qualified
 * name that capture normalization removed from a named receiver type. */
export function goQualifiedTypeLookupSpelling(
  typeRef: GoInitializerType,
  scopes?: ScopeResolutionIndexes,
): string | null | undefined {
  const written = typeRef.declaredSpelling;
  if (typeRef.openGoResult) return null;
  if (isGoUnnamedContainerType(written ?? typeRef.rawName)) return null;
  // No `.` in the written type means no qualifier to recover; most bindings
  // take this exit before any wrapper stripping.
  if (written === undefined || !written.includes('.')) return undefined;
  // `func() *models.User` leaves `*models.User` after the return is unwrapped.
  const qualified = stripGoOuterTypePrefixes(normalizeGoReturnType(written));
  // The spelling must name `rawName` itself, only qualified: that is the cut
  // `normalizeGoTypeName` made. A binding whose type a chain step replaced
  // (`u *models.User` landing on a package-level `User *auth.Principal`) keeps
  // its own spelling but not its own `rawName`, and must not borrow either.
  if (!GO_QUALIFIED_TYPE_NAME_RE.test(qualified)) return undefined;
  // A subscript keeps its element's written pointer spelling as the raw name.
  // Removing that pointer still requires lookup in the declared import.
  if (written === typeRef.rawName && written.startsWith('*')) {
    if (written !== `*${qualified}` || !scopes) return null;
    return qualifiedStructPointer(typeRef, qualified, scopes);
  }
  return qualified.endsWith(`.${typeRef.rawName}`) ? qualified : undefined;
}

function stripGoOuterTypePrefixes(text: string): string {
  let t = text.trim();
  let previous: string;
  do {
    previous = t;
    while (t.startsWith('*')) t = t.slice(1).trim();
    if (t.startsWith('[]')) t = t.slice(2).trim();
    t = t.replace(/^\[[^\]]+\]\s*/, '');
  } while (t !== previous);
  return t;
}
