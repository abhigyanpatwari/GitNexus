import type { CaptureMatch, ParsedImport, ParsedTypeBinding, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { moduleScopeIdOf } from '../../scope-resolution/scope/walkers.js';
import { matchingGoDelimiter } from './generic-type-parameters.js';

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
  const type = captures['@type-binding.type']?.text;
  if (type === undefined) return null;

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
  return { boundName: name, rawTypeName: normalize(type), source };
}

// Go's capture-time normalization expects a single-line element after any leading whitespace.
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
  if (!element || hasGoSpellingLineBreak(element)) return undefined;
  if (acceptsKey && !acceptsKey(text.slice(keyStart, end).trim())) return rejectOperand?.();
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
  let t = text.trim();
  t = stripGoOuterTypePrefixes(t);
  const mapValue = goMapValueType(t);
  if (mapValue !== undefined) t = mapValue;
  t = stripGoOuterTypePrefixes(t.replace(/^(?:<-)?chan(?:<-)?\s+/, ''));
  t = goFunctionResult(t);
  // The field types and tags of an anonymous struct may contain dots and brackets.
  // Its complete spelling is the operand type, and has no terminal class name.
  if (/^struct\s*\{/.test(t)) return t;
  const dot = t.lastIndexOf('.');
  if (dot !== -1) t = t.slice(dot + 1);
  const bracket = t.indexOf('[');
  if (bracket !== -1) t = t.slice(0, bracket).trimEnd();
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
  if (t.startsWith('(') && t.includes(',')) {
    const closeIdx = t.indexOf(',');
    t = t.slice(1, closeIdx).trim();
  }
  t = stripGoOuterTypePrefixes(t);
  const mapValue = goMapValueType(t);
  if (mapValue !== undefined) t = mapValue;
  t = stripGoOuterTypePrefixes(t.replace(/^(?:<-)?chan(?:<-)?\s+/, ''));
  t = goFunctionResult(t);
  // Preserve dotted qualified names for cross-package resolution.
  const bracket = t.indexOf('[');
  if (bracket !== -1) t = t.slice(0, bracket).trimEnd();
  return t;
}

/** `pkg.Type` and nothing else: one qualifier, both halves Go identifiers
 *  (letters per the spec, so Unicode, not just ASCII). */
const GO_QUALIFIED_TYPE_NAME_RE = /^[\p{L}_][\p{L}\p{Nd}_]*\.[\p{L}_][\p{L}\p{Nd}_]*$/u;

/**
 * Go's `ScopeResolver.qualifiedTypeLookupSpelling`: the `pkg.Type` a binding's
 * written type names, or `undefined` when it names no package.
 *
 * `normalizeGoTypeName` cuts the qualifier at capture (`*models.User` →
 * `User`), so `rawName` cannot tell `models.User` from `api.User`. The written
 * spelling (`TypeRef.declaredSpelling`) still has it, and `normalizeGoReturnType`
 * — the reduction return types already get — strips the same pointer, slice,
 * map, channel and func wrappers while keeping it. A `rawName` that is already
 * qualified (a return type) needs nothing from here.
 */
export function goQualifiedTypeLookupSpelling(typeRef: TypeRef, scopes?: ScopeResolutionIndexes) {
  // Field names do not shadow the package qualifier in their own type.
  if (scopes && typeRef.source === 'annotation') {
    // An index step preserves the pointer on its element type (e.g. *pkg.Row).
    const spelling = goPointerBaseType(typeRef.rawName) ?? typeRef.rawName;
    if (GO_QUALIFIED_TYPE_NAME_RE.test(spelling)) {
      const scope = moduleScopeIdOf(typeRef.declaredAtScope, scopes);
      if (scope) return { spelling, scope };
    }
  }
  const written = typeRef.declaredSpelling;
  // No `.` in the written type means no qualifier to recover; most bindings
  // take this exit before any wrapper stripping.
  if (written === undefined || !written.includes('.') || typeRef.rawName.includes('.')) {
    return undefined;
  }
  // `func() *models.User` leaves `*models.User` after the return is unwrapped.
  const qualified = stripGoOuterTypePrefixes(normalizeGoReturnType(written));
  // The spelling must name `rawName` itself, only qualified: that is the cut
  // `normalizeGoTypeName` made. A binding whose type a chain step replaced
  // (`u *models.User` landing on a package-level `User *auth.Principal`) keeps
  // its own spelling but not its own `rawName`, and must not borrow either.
  return GO_QUALIFIED_TYPE_NAME_RE.test(qualified) && qualified.endsWith(`.${typeRef.rawName}`)
    ? qualified
    : undefined;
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
