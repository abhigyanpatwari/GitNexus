import type { CaptureMatch, ParsedImport, ParsedTypeBinding, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  moduleScopeIdOf,
  resolveClassBindingForName,
} from '../../scope-resolution/scope/walkers.js';
import { goIsNamespaceMemberVisible } from './namespace-member-visibility.js';
import type { GoInitializerType } from './initializer-values.js';
import {
  goWithoutComments,
  matchingGoDelimiter,
  splitTopLevelGoList,
} from './generic-type-parameters.js';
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
  if (name === undefined) return null;
  const member = captures['@type-binding.member-access'];
  if (member !== undefined) {
    // The resolver follows this value path to the selected member's type.
    return { boundName: name, rawTypeName: member.text, source: 'assignment-inferred' };
  }
  const written = captures['@type-binding.type']?.text;
  if (written === undefined) return null;
  // Anonymous struct fields retain the complete source type, including
  // comments and tags. They have no nominal owner to normalize.
  const structBody = written.startsWith('struct') ? skipGoTypeTrivia(written, 6) : undefined;
  const type =
    structBody !== undefined && written[structBody] === '{'
      ? written.trim()
      : canonicalGoTypeSpelling(written);

  let source: TypeRef['source'] = 'annotation';
  let normalize = normalizeGoTypeName;
  if (captures['@type-binding.self']) {
    // The receiver's pointer spelling determines its method set.
    source = 'self';
    normalize = (value) => value.trim();
  } else if (captures['@type-binding.constructor'] || captures['@type-binding.call-return']) {
    source = 'constructor-inferred';
  } else if (captures['@type-binding.new']) {
    source = 'constructor-inferred';
  } else if (captures['@type-binding.field']) {
    // Struct fields carry an explicit type in the declaring file.
    normalize = normalizeGoReturnType;
  } else if (
    captures['@type-binding.range'] ||
    captures['@type-binding.index'] ||
    captures['@type-binding.multi-assign'] ||
    captures['@type-binding.make']
  ) {
    source = 'constructor-inferred';
  } else if (captures['@type-binding.return']) {
    source = 'return-annotation';
    normalize = normalizeGoReturnType;
  } else if (captures['@type-binding.alias']) {
    source = 'assignment-inferred';
  } else if (captures['@type-binding.parameter']) {
    source = 'parameter-annotation';
  }
  // The assignment capture is the explicit type of a var_spec or const_spec.
  // Copies (x := y) use the alias capture above, never this annotation.
  return {
    boundName: name,
    rawTypeName: normalize(type),
    ...(type === written.trim() ? {} : { declaredSpelling: type }),
    source,
  };
}

// Go's capture-time normalization expects a single-line element after any leading whitespace.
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
  const last = before.at(-1);
  const next = text.charAt(at);
  if (last === undefined || next === '') return false;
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
  let index = 0;
  while (index < text.length) {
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
    index++;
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
  let index = 0;
  while (index < source.length) {
    const char = source.charAt(index);
    if (isGoLiteralDelimiter(char)) {
      const end = goLiteralEnd(source, index);
      write(source.slice(index, end + 1));
      index = end + 1;
      continue;
    }
    if (GO_SPACE_RE.test(char)) {
      const end = nextGoToken(source, index + 1);
      if (gofmtKeepsSpace(tail, source, end, depth, endsWithTypeArguments)) write(' ');
      index = end;
      continue;
    }
    depth = goSignatureDepth(depth, char);
    write(char);
    index++;
    if (needsGoChannelSpace(tail, source.charAt(index))) write(' ');
  }
  return out.join('');
}

const goLineTerminators = ['\n', '\r', '\u2028', '\u2029'];

function hasGoSpellingLineBreak(text: string): boolean {
  return goLineTerminators.some((lineBreak) => text.includes(lineBreak));
}

function bracketSuffix(
  text: string,
  keyStart: number,
  allowEmptyKey: boolean,
  acceptsKey?: (key: string) => boolean,
  rejectOperand?: () => undefined,
): string | undefined {
  const end = matchingGoDelimiter(text, keyStart - 1);
  if (text[end] !== ']' || (!allowEmptyKey && end === keyStart)) return undefined;
  const element = goElementSpelling(text, end + 1);
  if (!element || (allowEmptyKey && hasGoSpellingLineBreak(element))) return undefined;
  if (acceptsKey && !acceptsKey(goWithoutComments(text.slice(keyStart, end)).trim()))
    return rejectOperand?.();
  return element.trimEnd();
}

/** `map[K]V` → `V`, trimmed. `undefined` when `text` is not a map spelling. */
export function goMapValueType(
  text: string,
  acceptsKey?: (key: string) => boolean,
  rejectOperand?: () => undefined,
): string | undefined {
  if (!text.startsWith('map')) return undefined;
  const open = skipGoTypeTrivia(text, 3);
  return open !== undefined && text[open] === '['
    ? bracketSuffix(text, open + 1, false, acceptsKey, rejectOperand)
    : undefined;
}

/** Parse a range's key with the same quote, bracket and comment handling as indexing. */
export function goMapTypeParts(
  text: string,
): { readonly key: string; readonly value: string } | undefined {
  let key: string | undefined;
  const value = goMapValueType(text, (written) => {
    key = written;
    return written.length > 0;
  });
  return key && value ? { key, value } : undefined;
}

/** Skip Go whitespace and comments between tokens in a captured type spelling. */
export function skipGoTypeTrivia(text: string, start: number): number | undefined {
  let i = start;
  while (i < text.length) {
    if (/\s/.test(text[i]!)) {
      i++;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return undefined;
      i = end + 2;
    } else if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i + 2);
      if (end < 0) return undefined;
      i = end + 1;
    } else {
      break;
    }
  }
  return i;
}

export function goElementSpelling(text: string, start: number): string | undefined {
  const element = skipGoTypeTrivia(text, start);
  if (element === undefined || element >= text.length) return undefined;
  if (text[element] !== '*') return text.slice(element);
  const pointed = skipGoTypeTrivia(text, element + 1);
  return pointed !== undefined && pointed < text.length ? '*' + text.slice(pointed) : undefined;
}

/** Go permits indexing a pointer to an array, but not a pointer to a slice. */
function goPointerArrayElement(text: string): string | undefined {
  const start = skipGoTypeTrivia(text, 1);
  if (start === undefined || text[start] !== '[') return undefined;
  const bound = skipGoTypeTrivia(text, start + 1);
  if (bound === undefined || text[bound] === ']') return undefined;
  const end = matchingGoDelimiter(text, start);
  if (text[end] !== ']') return undefined;
  return goElementSpelling(text, end + 1);
}

/** Keep the element's pointer and package spelling across an index step. */
export function goIndexedElementType(text: string): string | undefined {
  const spelling = text.trim();
  if (spelling.startsWith('*')) return goPointerArrayElement(spelling);
  return spelling.startsWith('[') ? bracketSuffix(spelling, 1, true) : goMapValueType(spelling);
}

function goFunctionResult(text: string): string {
  if (!text.startsWith('func(')) return text;
  const end = text.indexOf(')', 5);
  if (end < 0) return text;
  const result = text.slice(end + 1).trimStart();
  return hasGoSpellingLineBreak(result) ? text : result.trimEnd();
}

/** A selector can dereference one pointer to its named base. */
export function goPointerBaseType(spelling: string): string | undefined {
  return spelling.startsWith('*') ? spelling.slice(1).trim() : undefined;
}

export function normalizeGoTypeName(text: string): string {
  return goTypeHead(text.trim(), false);
}

function goTypeHead(text: string, keepQualifier: boolean): string {
  let t = stripGoOuterTypePrefixes(text);
  const mapValue = goMapValueType(t);
  if (mapValue !== undefined) t = mapValue;
  t = stripGoOuterTypePrefixes(t.replace(/^(?:<-)?chan(?:<-)?\s+/, ''));
  t = goFunctionResult(t);
  // The field types and tags of an anonymous struct may contain dots and brackets.
  // Its complete spelling is the operand type, and has no terminal class name.
  if (t.startsWith('struct')) {
    const open = skipGoTypeTrivia(t, 'struct'.length);
    if (open !== undefined && t[open] === '{') return t;
  }
  // Only the base can qualify a type. A generic argument can come from a different package.
  const bracket = t.indexOf('[');
  if (bracket !== -1) t = t.slice(0, bracket).trimEnd();
  const dot = t.lastIndexOf('.');
  return !keepQualifier && dot !== -1 ? t.slice(dot + 1) : t;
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
  return goTypeHead(t, true);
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

/** `spelling` is one pointer to a struct of an imported package, `*pkg.T` or `*pkg.T[A]`. */
export function isGoQualifiedStructPointer(
  ref: TypeRef,
  spelling: string,
  scopes: ScopeResolutionIndexes,
): boolean {
  const base = goPointerBaseType(spelling);
  if (base === undefined || base.startsWith('*') || isGoUnnamedContainerType(base)) return false;
  const name = normalizeGoReturnType(base);
  return GO_QUALIFIED_TYPE_NAME_RE.test(name) && qualifiedStructPointer(ref, name, scopes) !== null;
}

// Field names do not shadow the package qualifier in their own type.
function goAnnotationLookup(typeRef: GoInitializerType, scopes: ScopeResolutionIndexes) {
  // An index step preserves the pointer on its element type (e.g. *pkg.Row).
  const spelling = goPointerBaseType(typeRef.rawName) ?? typeRef.rawName;
  if (!GO_QUALIFIED_TYPE_NAME_RE.test(spelling)) return undefined;
  if (typeRef.rawName.startsWith('*') && !qualifiedStructPointer(typeRef, spelling, scopes))
    return null;
  const scope = moduleScopeIdOf(typeRef.declaredAtScope, scopes);
  return scope ? { spelling, scope } : undefined;
}

/**
 * Go's `ScopeResolver.qualifiedTypeLookupSpelling`: the `pkg.Type` a binding's
 * written type names, `null` for a refused receiver (such as an unnamed
 * container), or `undefined` when it names no package.
 *
 * `normalizeGoTypeName` cuts the qualifier at capture (`*models.User` →
 * `User`), so `rawName` cannot tell `models.User` from `api.User`. The written
 * spelling (`TypeRef.declaredSpelling`) still has it, and `normalizeGoReturnType`
 * — the reduction return types already get — strips the same pointer, slice,
 * map, channel and func wrappers while keeping it. A `rawName` that is already
 * qualified (a return type) needs nothing from here.
 */
export function goQualifiedTypeLookupSpelling(
  typeRef: GoInitializerType,
  scopes?: ScopeResolutionIndexes,
) {
  const written = typeRef.declaredSpelling;
  if (typeRef.openGoResult) return null;
  if (isGoUnnamedContainerType(written ?? typeRef.rawName)) return null;
  if (scopes && typeRef.source === 'annotation') {
    const annotation = goAnnotationLookup(typeRef, scopes);
    if (annotation !== undefined) return annotation;
  }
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
