/**
 * C++ class template specialization matching and partial ordering
 * (ISO `[temp.class.spec.match]`, `[temp.class.order]`, issue #1896).
 *
 * Precedence:
 *   1. Explicit full specializations (`!typeParameters?.length`) whose
 *      normalized template arguments match `wantedArgs` win immediately.
 *   2. Candidate partial specializations (`typeParameters.length > 0`) unify
 *      their pattern arguments against `wantedArgs`; every declared template
 *      parameter must be bound consistently.
 *   3. Multiple matching partial specializations are ranked by `[temp.class.order]`:
 *      `A` is strictly more specialized than `B` iff `B`'s pattern unifies
 *      against skolemized `A` and `A`'s pattern does not unify against
 *      skolemized `B`. An incomparable or tied best match is ambiguous.
 */

import type { ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { bindsTypeParameter } from '../../scope-resolution/scope/walkers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { syntaxOffsets } from '../../utils/type-parameters.js';
import {
  canonicalArrayExtent,
  characterId,
  integerId,
  measuredSize,
  splitIntegerArgument,
  type CppParameterKind,
} from './integer-literal.js';
import { CPP_FUNDAMENTAL_POINTEE } from './interpret.js';
import type { CppTemplateFacts } from './template-parameters.js';

export type CvFlag = 'const' | 'volatile';

export type CppTypeTerm =
  | {
      readonly kind: 'pointer';
      readonly pointee: CppTypeTerm;
      readonly cv: ReadonlySet<CvFlag>;
    }
  | {
      readonly kind: 'lvalue-ref';
      readonly target: CppTypeTerm;
    }
  | {
      readonly kind: 'rvalue-ref';
      readonly target: CppTypeTerm;
    }
  | {
      readonly kind: 'array';
      readonly element: CppTypeTerm;
      readonly bound: string | null;
    }
  | {
      readonly kind: 'app';
      readonly name: string;
      readonly qualifier: string;
      readonly args: readonly CppTypeTerm[];
      readonly cv: ReadonlySet<CvFlag>;
    }
  | {
      readonly kind: 'named';
      readonly name: string;
      readonly qualifier: string;
      readonly cv: ReadonlySet<CvFlag>;
      /** An extent constrains the value of N without preserving its literal suffix. */
      readonly fromArrayBound?: true;
    };

const EMPTY_CV: ReadonlySet<CvFlag> = new Set();

const FUNDAMENTAL_ALIASES: Readonly<Record<string, string>> = {
  'signed int': 'int',
  signed: 'int',
  'unsigned int': 'unsigned',
  'short int': 'short',
  'signed short': 'short',
  'signed short int': 'short',
  'unsigned short int': 'unsigned short',
  'long int': 'long',
  'signed long': 'long',
  'signed long int': 'long',
  'unsigned long int': 'unsigned long',
  'long long int': 'long long',
  'signed long long': 'long long',
  'signed long long int': 'long long',
  'unsigned long long int': 'unsigned long long',
};

const VALID_SIMPLE_NAME_RE = /^[_\p{XID_Start}]\p{XID_Continue}*$/u;

const SQUEEZED_FUNDAMENTAL_NAMES: ReadonlySet<string> = new Set([
  'void',
  'bool',
  'char',
  'wchar_t',
  'char8_t',
  'char16_t',
  'char32_t',
  'short',
  'int',
  'long',
  'signed',
  'unsigned',
  'float',
  'double',
  'size_t',
  'ptrdiff_t',
  'nullptr_t',
]);

// A written base or qualifier retains token boundaries. Only metadata
// with whitespace removed can require recovery of a squeezed cv prefix.
type TemplateSpelling = ReadonlySet<string> | 'source';

// Only an encoding prefix may lie outside a single literal. A suffix calls
// an operator whose result depends on the scope.
function isStringLiteral(text: string) {
  const prefix = /^(?:u8|[LUu])?R?(?=")/.exec(text)?.[0];
  return Array.from(syntaxOffsets(text)).length === prefix?.length;
}

/**
 * Parse a C++ template-argument type/value spelling into a structured term.
 * Returns `null` for dependent member types (`typename T::U`), `decltype(...)`,
 * pack expansions (`Ts...`), function types, or malformed tokens.
 *
 * `knownParamNames` enables exact recovery of whitespace-squeezed declaration
 * tokens (`def.templateArguments` stores `'constT*'` for `S<const T*>`).
 * Pass `'source'` for intact spellings, where `constT` is one identifier.
 */
export function parseCppTypeTerm(
  raw: string,
  knownParamNames?: TemplateSpelling,
): CppTypeTerm | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  // Keep a nested sizeof(type) comparable with a written default without
  // guessing a target ABI or evaluating a scope-dependent expression.
  if (trimmed.startsWith('sizeof')) {
    const type = /^sizeof\s*\(([^()]*)\)$/.exec(trimmed)?.[1];
    const words =
      type && fundamentalSpelling(type.replaceAll(/\b(?:const|volatile)\b/g, ' ').trim());
    if (words && CPP_FUNDAMENTAL_POINTEE.test(words)) {
      const canonical = FUNDAMENTAL_ALIASES[words] ?? words;
      return { kind: 'named', name: `sizeof(${canonical})`, qualifier: '', cv: EMPTY_CV };
    }
    const literal = /^sizeof\s*\((.*)\)$/su.exec(trimmed)?.[1].trim();
    if (literal && isStringLiteral(literal))
      return { kind: 'named', name: `sizeof(${literal})`, qualifier: '', cv: EMPTY_CV };
  }
  if (
    trimmed.includes('...') ||
    /\b(?:typename|decltype)\b/.test(trimmed) ||
    hasTopLevelParens(trimmed)
  ) {
    return null;
  }
  return parseDeclaratorTerm(trimmed, knownParamNames);
}

function parseDeclaratorTerm(text: string, knownParamNames?: TemplateSpelling): CppTypeTerm | null {
  const s = text.trim();
  if (s.length === 0) return null;

  // References sit outermost in C++ declarators (`const T*&` is ref-to-pointer).
  if (s.endsWith('&&')) {
    const inner = parseDeclaratorTerm(s.slice(0, -2), knownParamNames);
    return inner === null ? null : { kind: 'rvalue-ref', target: inner };
  }
  if (s.endsWith('&')) {
    const inner = parseDeclaratorTerm(s.slice(0, -1), knownParamNames);
    return inner === null ? null : { kind: 'lvalue-ref', target: inner };
  }

  // Array declarator suffix (`T[N]` or `T[]`) outside angle brackets.
  if (s.endsWith(']')) return parseArrayTerm(s, knownParamNames);

  // Pointer layer: peel trailing cv-qualifiers belonging to a top-level `*`
  // (`int * const` -> pointer(cv={const}) to `int`; `const int *` -> pointer(cv={}) to `const int`).
  const peeledPtr = peelTrailingPointer(s);
  if (peeledPtr !== null) {
    const pointee = parseDeclaratorTerm(peeledPtr.rest, knownParamNames);
    return pointee === null ? null : { kind: 'pointer', pointee, cv: peeledPtr.cv };
  }

  return parseBaseTerm(s, knownParamNames);
}

function arrayBound(bound: string) {
  if (!bound) return null;
  if (
    VALID_SIMPLE_NAME_RE.test(bound) ||
    splitIntegerArgument(bound) ||
    characterId(bound, false)
  ) {
    return canonicalArrayExtent(bound);
  }
}

function parseArrayTerm(s: string, knownParamNames?: TemplateSpelling): CppTypeTerm | null {
  // [dcl.array] The first bound is outermost. Build int[3][4] by applying
  // [4] to int first, just as for Row[3] with Row = int[4].
  const bounds: (string | null)[] = [];
  do {
    const open = findMatchingOpenBracket(s, s.length - 1);
    if (open <= 0) return null;
    const bound = arrayBound(s.slice(open + 1, -1).trim());
    if (bound === undefined) return null;
    bounds.push(bound);
    s = s.slice(0, open).trimEnd();
  } while (s.endsWith(']'));
  let element = parseDeclaratorTerm(s, knownParamNames);
  if (!element) return null;
  for (const bound of bounds) element = { kind: 'array', element, bound };
  return element;
}

function peelTrailingPointer(text: string): { rest: string; cv: ReadonlySet<CvFlag> } | null {
  let work = text.trim();
  const cv = new Set<CvFlag>();
  for (;;) {
    const m = /^(.*\S)\s+(const|volatile)$/.exec(work);
    // Also handle `int*const` with no space between `*` and `const`.
    const compact = m === null ? /^(.*\*)(const|volatile)$/.exec(work) : null;
    const hit = m ?? compact;
    if (hit === null) break;
    const prefix = hit[1].trim();
    if (!endsOutsideAngles(prefix)) break;
    cv.add(hit[2] as CvFlag);
    work = prefix;
  }
  if (!work.endsWith('*') || !endsOutsideAngles(work)) return null;
  const rest = work.slice(0, -1).trim();
  if (rest.length === 0) return null;
  return { rest, cv: cv.size === 0 ? EMPTY_CV : cv };
}

// Normalize specifier order before looking up equivalent fundamental types.
// Keep the two occurrences of long in long long, and signed in signed char.
function fundamentalOrder(word: string) {
  if (word === 'signed' || word === 'unsigned') return 0;
  if (word === 'short' || word === 'long') return 1;
  return 2;
}

/** "int unsigned" and "unsigned int" are one type. */
function fundamentalSpelling(type: string) {
  const words = type.split(/\s+/);
  if (words.length > 1 && CPP_FUNDAMENTAL_POINTEE.test(type))
    words.sort((a, b) => fundamentalOrder(a) - fundamentalOrder(b));
  return words.join(' ');
}

function parseBaseTerm(text: string, knownParamNames?: TemplateSpelling): CppTypeTerm | null {
  const { core, cv: baseCv } = extractTopLevelSpecifiers(text, knownParamNames);
  if (core.length === 0) return null;
  const cv = baseCv;

  const { qualifier, tail } = splitTopLevelQualifier(core, knownParamNames);
  const ltIdx = findTopLevelChar(tail, '<');
  if (ltIdx >= 0) return parseTemplateApplication(tail, ltIdx, qualifier, cv, knownParamNames);

  const literal = qualifier === '' && splitIntegerArgument(tail);
  if (literal) {
    return { kind: 'named', name: integerId(tail, true, literal), qualifier: '', cv };
  }
  if (!qualifier && /^(?:u8|[LUu])?'/.test(tail)) {
    const name = characterId(tail, true);
    return name ? { kind: 'named', name, qualifier, cv } : null;
  }

  const normalizedMultiWord = fundamentalSpelling(tail);
  const canonical = FUNDAMENTAL_ALIASES[normalizedMultiWord] ?? normalizedMultiWord;
  if (VALID_SIMPLE_NAME_RE.test(canonical)) {
    return { kind: 'named', name: canonical, qualifier, cv };
  }
  if (
    qualifier === '' &&
    /^(?:unsigned|signed|short|long)(?:\s+(?:unsigned|signed|short|long|int|char|double))+$/.test(
      canonical,
    )
  ) {
    return { kind: 'named', name: canonical, qualifier: '', cv };
  }
  return null;
}

function parseTemplateApplication(
  tail: string,
  ltIdx: number,
  qualifier: string,
  cv: ReadonlySet<CvFlag>,
  knownParamNames?: TemplateSpelling,
): CppTypeTerm | null {
  if (!tail.endsWith('>')) return null;
  const name = tail.slice(0, ltIdx).trim();
  if (!VALID_SIMPLE_NAME_RE.test(name)) return null;
  const argsRaw = splitTopLevelComma(tail.slice(ltIdx + 1, -1));
  if (argsRaw === null) return null;
  const args: CppTypeTerm[] = [];
  for (const argText of argsRaw) {
    if (argText.length === 0) continue;
    const parsed = parseCppTypeTerm(argText, knownParamNames);
    if (parsed === null) return null;
    args.push(parsed);
  }
  return { kind: 'app', name, qualifier, args, cv };
}

function extractTopLevelSpecifiers(
  text: string,
  knownParamNames?: TemplateSpelling,
): {
  core: string;
  cv: ReadonlySet<CvFlag>;
} {
  // Tokenize top-level words outside `<...>` so qualifiers inside template
  // argument lists (`Box<const int>`) stay untouched.
  const cv = new Set<CvFlag>();
  const kept: string[] = [];
  let angleDepth = 0;
  let tokenStart = 0;

  const flush = (end: number): void => {
    const seg = text.slice(tokenStart, end).trim();
    if (seg.length === 0) return;
    if (seg === 'const' || seg === 'volatile') {
      cv.add(seg);
      return;
    }
    if (seg === 'struct' || seg === 'class' || seg === 'enum' || seg === 'union') {
      return;
    }
    kept.push(seg);
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '<') {
      angleDepth++;
    } else if (ch === '>') {
      if (angleDepth > 0) angleDepth--;
    } else if (angleDepth === 0 && /\s/.test(ch)) {
      flush(i);
      tokenStart = i + 1;
    }
  }
  flush(text.length);

  // Older templateArguments can have squeezed cv prefixes or suffixes
  // (`constT`, `constint`, `conststd::string`).
  let core = kept.join(' ').trim();
  if (knownParamNames !== 'source' && !core.includes(' ')) {
    core = peelSqueezedCv(core, cv, knownParamNames);
  }

  return {
    core,
    cv: cv.size === 0 ? EMPTY_CV : cv,
  };
}

function squeezedTypeCore(
  token: string,
  keyword: CvFlag,
  knownParamNames?: ReadonlySet<string>,
): string | undefined {
  if (token.length <= keyword.length) return undefined;
  if (token.startsWith(keyword)) {
    const rest = token.slice(keyword.length);
    if (isPlausibleSqueezedTypeCore(rest, knownParamNames)) return rest;
  }
  if (token.endsWith(keyword)) {
    const rest = token.slice(0, -keyword.length);
    if (isPlausibleSqueezedTypeCore(rest, knownParamNames)) return rest;
  }
  return undefined;
}

function peelSqueezedCv(
  token: string,
  cv: Set<CvFlag>,
  knownParamNames?: ReadonlySet<string>,
): string {
  let work = token;
  for (;;) {
    let changed = false;
    for (const kw of ['const', 'volatile'] as const) {
      const rest = squeezedTypeCore(work, kw, knownParamNames);
      if (rest === undefined) continue;
      cv.add(kw);
      work = rest;
      changed = true;
      break;
    }
    if (!changed) break;
  }
  return work;
}

function isPlausibleSqueezedTypeCore(
  candidate: string,
  knownParamNames?: ReadonlySet<string>,
): boolean {
  if (knownParamNames?.has(candidate) === true) return true;
  if (SQUEEZED_FUNDAMENTAL_NAMES.has(candidate)) return true;
  if (candidate.startsWith('::') || candidate.includes('::')) return true;
  const lt = candidate.indexOf('<');
  const head = lt > 0 ? candidate.slice(0, lt) : candidate;
  if (knownParamNames?.has(head) === true || SQUEEZED_FUNDAMENTAL_NAMES.has(head)) return true;
  // PascalCase user class/param (`constUser`, `constT`) vs snake_case (`constant` / `const_iterator`).
  return /^[A-Z]\w*$/.test(head);
}

function splitTopLevelQualifier(text: string, knownParamNames?: TemplateSpelling) {
  if (!text.includes('::')) return { qualifier: '', tail: text.trim() };
  let angleDepth = 0;
  let start = 0;
  const parts: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '<') angleDepth++;
    else if (ch === '>' && angleDepth > 0) angleDepth--;
    else if (angleDepth === 0 && ch === ':' && text[i + 1] === ':') {
      // Parse each enclosing specialization before removing whitespace.
      // Outer<unsigned int> denotes Outer<unsigned>, not Outer<unsignedint>.
      const part = text.slice(start, i).trim();
      const term = part.includes('<') && parseCppTypeTerm(part, knownParamNames);
      parts.push(term ? canonicalCppTypeTerm(term) : part.replace(/\s+/g, ''));
      start = i + 2;
      i++;
    }
  }
  return {
    // The global namespace is itself a qualifier. Only a bare name
    // can bind a template parameter with the same spelling.
    qualifier: start === 2 ? '::' : parts.join('::'),
    tail: text.slice(start).trim(),
  };
}

function splitTopLevelComma(text: string): string[] | null {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '<' || ch === '[' || ch === '(') depth++;
    else if (ch === '>' || ch === ']' || ch === ')') {
      depth--;
      if (depth < 0) return null;
    } else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (depth !== 0) return null;
  const tail = text.slice(start).trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

function findTopLevelChar(text: string, target: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === target && depth === 0) return i;
    if (ch === '<' || ch === '[' || ch === '(') depth++;
    else if (ch === '>' || ch === ']' || ch === ')') depth = Math.max(0, depth - 1);
  }
  return -1;
}

function findMatchingOpenBracket(text: string, closeIdx: number): number {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const ch = text[i];
    if (ch === ']') depth++;
    else if (ch === '[') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function endsOutsideAngles(text: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === '<') depth++;
    else if (ch === '>' && depth > 0) depth--;
  }
  return depth === 0;
}

function hasTopLevelParens(text: string): boolean {
  let angleDepth = 0;
  for (const ch of text) {
    if (ch === '<') angleDepth++;
    else if (ch === '>' && angleDepth > 0) angleDepth--;
    else if (angleDepth === 0 && (ch === '(' || ch === ')')) return true;
  }
  return false;
}

function formatCvPrefix(cv: ReadonlySet<CvFlag>): string {
  if (cv.size === 0) return '';
  const parts: string[] = [];
  if (cv.has('const')) parts.push('const');
  if (cv.has('volatile')) parts.push('volatile');
  return `${parts.join(' ')} `;
}

function formatCvSuffix(cv: ReadonlySet<CvFlag>): string {
  if (cv.size === 0) return '';
  const parts: string[] = [];
  if (cv.has('const')) parts.push('const');
  if (cv.has('volatile')) parts.push('volatile');
  return ` ${parts.join(' ')}`;
}

function qualifierPrefix(qualifier: string): string {
  return qualifier === '' || qualifier === '::' ? qualifier : qualifier + '::';
}

/** Deterministic canonical spelling of a parsed `CppTypeTerm`. */
export function canonicalCppTypeTerm(term: CppTypeTerm): string {
  switch (term.kind) {
    case 'named': {
      const q = qualifierPrefix(term.qualifier);
      return `${formatCvPrefix(term.cv)}${q}${term.name}`;
    }
    case 'app': {
      const q = qualifierPrefix(term.qualifier);
      const args = term.args.map(canonicalCppTypeTerm).join(', ');
      return `${formatCvPrefix(term.cv)}${q}${term.name}<${args}>`;
    }
    case 'pointer':
      return `${canonicalCppTypeTerm(term.pointee)}*${formatCvSuffix(term.cv)}`;
    case 'lvalue-ref':
      return `${canonicalCppTypeTerm(term.target)}&`;
    case 'rvalue-ref':
      return `${canonicalCppTypeTerm(term.target)}&&`;
    case 'array': {
      let dimensions = '';
      while (term.kind === 'array') {
        dimensions += `[${term.bound ?? ''}]`;
        term = term.element;
      }
      return canonicalCppTypeTerm(term) + dimensions;
    }
  }
}

function cvEqual(a: ReadonlySet<CvFlag>, b: ReadonlySet<CvFlag>): boolean {
  if (a.size !== b.size) return false;
  for (const flag of a) if (!b.has(flag)) return false;
  return true;
}

function cvSubset(sub: ReadonlySet<CvFlag>, sup: ReadonlySet<CvFlag>): boolean {
  for (const flag of sub) if (!sup.has(flag)) return false;
  return true;
}

function termTopLevelCv(term: CppTypeTerm): ReadonlySet<CvFlag> {
  if (term.kind === 'named' || term.kind === 'app' || term.kind === 'pointer') return term.cv;
  return EMPTY_CV;
}

function stripTermTopLevelCv(term: CppTypeTerm, toRemove: ReadonlySet<CvFlag>): CppTypeTerm {
  if (toRemove.size === 0) return term;
  if (term.kind !== 'named' && term.kind !== 'app' && term.kind !== 'pointer') return term;
  if (term.cv.size === 0) return term;
  const next = new Set<CvFlag>();
  for (const f of term.cv) if (!toRemove.has(f)) next.add(f);
  return { ...term, cv: next.size === 0 ? EMPTY_CV : next };
}

// An unqualified name can refer to a user-defined type even when the same
// spelling exists in std. These terms carry no evidence of a using declaration.
function termsEqual(a: CppTypeTerm, b: CppTypeTerm): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'named':
      return (
        b.kind === 'named' &&
        a.name === b.name &&
        a.qualifier === b.qualifier &&
        cvEqual(a.cv, b.cv)
      );
    case 'app':
      return (
        b.kind === 'app' &&
        a.name === b.name &&
        a.qualifier === b.qualifier &&
        cvEqual(a.cv, b.cv) &&
        a.args.length === b.args.length &&
        a.args.every((arg, i) => termsEqual(arg, b.args[i]))
      );
    case 'pointer':
      return b.kind === 'pointer' && cvEqual(a.cv, b.cv) && termsEqual(a.pointee, b.pointee);
    case 'lvalue-ref':
      return b.kind === 'lvalue-ref' && termsEqual(a.target, b.target);
    case 'rvalue-ref':
      return b.kind === 'rvalue-ref' && termsEqual(a.target, b.target);
    case 'array':
      return b.kind === 'array' && a.bound === b.bound && termsEqual(a.element, b.element);
  }
}

/** What the declarator or the written name of a type is, without the types inside it. */
function termHead(term: CppTypeTerm, identityOf: (name: string) => string | undefined) {
  if (term.kind !== 'named' && term.kind !== 'app') return term.kind;
  return identityOf(qualifierPrefix(term.qualifier) + term.name);
}

/** Whether a pattern such as T* certainly does not match an argument such as int.
 * `identityOf` has no answer for a name that can be an alias. */
export function excludesCppArgument(
  pattern: CppTypeTerm,
  argument: CppTypeTerm,
  paramNames: ReadonlySet<string>,
  identityOf: (name: string) => string | undefined,
): boolean {
  const head = termHead(argument, identityOf);
  if (!head) return false;
  const [cv, argumentCv] = [termTopLevelCv(pattern), termTopLevelCv(argument)];
  if (pattern.kind === 'named' && !pattern.qualifier && paramNames.has(pattern.name))
    return !cvSubset(cv, argumentCv);
  const patternHead = termHead(pattern, identityOf);
  if (!patternHead) return false;
  if (patternHead !== head || !cvEqual(cv, argumentCv)) return true;
  const [parts, others] = [innerTerms(pattern), innerTerms(argument)];
  return parts.some(
    (part, i) => others[i] && excludesCppArgument(part, others[i], paramNames, identityOf),
  );
}

function innerTerms(term: CppTypeTerm): readonly CppTypeTerm[] {
  switch (term.kind) {
    case 'named':
      return [];
    case 'app':
      return term.args;
    case 'pointer':
      return [term.pointee];
    case 'array':
      return [term.element];
    default:
      return [term.target];
  }
}

export interface CppUnifyOptions {
  /**
   * Apply function-call `[temp.deduct.call]` top-level parameter/argument
   * adjustments (reference unwrap, cv qualification conversion on `const T&`,
   * top-level cv decay on by-value parameters). Leave `false` (default) for
   * class partial specialization matching (`[temp.class.spec.match]`), where
   * `S<int>` does NOT match `S<const T&>` or `S<const T>`.
   */
  readonly adjustCallParam?: boolean;
  /** Both inputs have token boundaries, including in enclosing specializations. */
  readonly sourceSpelling?: boolean;
  /** Select the equivalent spelling that still resolves at the call site. */
  readonly sameBinding?: (a: CppTypeTerm, b: CppTypeTerm) => CppTypeTerm | undefined;
}

export function unifyCppTypePattern(
  patternRaw: string,
  argRaw: string,
  paramNames: ReadonlySet<string>,
  bindings: Map<string, CppTypeTerm>,
  options?: CppUnifyOptions,
): boolean {
  const source = options?.sourceSpelling ? 'source' : undefined;
  const pattern = parseCppTypeTerm(patternRaw, source ?? paramNames);
  const arg = parseCppTypeTerm(argRaw, source);
  if (pattern === null || arg === null) return false;
  return unifyTerms(
    pattern,
    arg,
    paramNames,
    bindings,
    options?.adjustCallParam === true,
    options?.sameBinding,
  );
}

function unifyTerms(
  pattern: CppTypeTerm,
  arg: CppTypeTerm,
  paramNames: ReadonlySet<string>,
  bindings: Map<string, CppTypeTerm>,
  adjustCallParam: boolean,
  sameBinding?: CppUnifyOptions['sameBinding'],
): boolean {
  let p = pattern;
  let a = arg;

  if (adjustCallParam) {
    // `[temp.deduct.call]/3`: unwrap argument reference before deduction.
    if (a.kind === 'lvalue-ref' || a.kind === 'rvalue-ref') a = a.target;

    if (p.kind === 'lvalue-ref' || p.kind === 'rvalue-ref') {
      const target = p.target;
      if (target.kind === 'named' && target.qualifier === '' && paramNames.has(target.name)) {
        // `const T&` / `T&` / `T&&`: qualification conversion allows binding a
        // non-const `int` to `const T&` with `T = int`; if `p` is non-const `T&`
        // and `a` is `const int`, `T` deduces to `const int`.
        const deduced = stripTermTopLevelCv(a, target.cv);
        return bindTemplateParam(target.name, deduced, bindings, sameBinding);
      }
      // `const std::vector<T>&` -> strip outer ref + top-level cv on `P` and `A`.
      p = stripTermTopLevelCv(target, termTopLevelCv(target));
      a = stripTermTopLevelCv(a, termTopLevelCv(a));
    } else {
      // By-value parameter (`void f(T)` / `Box(T)`): top-level cv decays on both `P` and `A`.
      p = stripTermTopLevelCv(p, termTopLevelCv(p));
      a = stripTermTopLevelCv(a, termTopLevelCv(a));
    }
  }

  return unifyTypeStructure(p, a, paramNames, bindings, sameBinding);
}

function unifyArrayBounds(
  pattern: string | null,
  arg: string | null,
  paramNames: ReadonlySet<string>,
  bindings: Map<string, CppTypeTerm>,
): boolean {
  if (pattern === null || arg === null || !paramNames.has(pattern)) return pattern === arg;
  return bindTemplateParam(
    pattern,
    { kind: 'named', name: arg, qualifier: '', cv: EMPTY_CV, fromArrayBound: true },
    bindings,
  );
}

function unifyTypeStructure(
  p: CppTypeTerm,
  a: CppTypeTerm,
  paramNames: ReadonlySet<string>,
  bindings: Map<string, CppTypeTerm>,
  sameBinding?: CppUnifyOptions['sameBinding'],
): boolean {
  // Template parameter leaf (`T`, `const T`, `volatile T`).
  if (p.kind === 'named' && p.qualifier === '' && paramNames.has(p.name)) {
    const argCv = termTopLevelCv(a);
    if (!cvSubset(p.cv, argCv)) return false;
    const deduced = stripTermTopLevelCv(a, p.cv);
    return bindTemplateParam(p.name, deduced, bindings, sameBinding);
  }

  if (p.kind !== a.kind) return false;

  switch (p.kind) {
    case 'named':
      return (
        a.kind === 'named' &&
        p.name === a.name &&
        p.qualifier === a.qualifier &&
        cvEqual(p.cv, a.cv)
      );
    case 'pointer':
      return (
        a.kind === 'pointer' &&
        cvEqual(p.cv, a.cv) &&
        unifyTypeStructure(p.pointee, a.pointee, paramNames, bindings, sameBinding)
      );
    case 'lvalue-ref':
      return (
        a.kind === 'lvalue-ref' &&
        unifyTypeStructure(p.target, a.target, paramNames, bindings, sameBinding)
      );
    case 'rvalue-ref':
      return (
        a.kind === 'rvalue-ref' &&
        unifyTypeStructure(p.target, a.target, paramNames, bindings, sameBinding)
      );
    case 'array':
      return (
        a.kind === 'array' &&
        unifyArrayBounds(p.bound, a.bound, paramNames, bindings) &&
        unifyTypeStructure(p.element, a.element, paramNames, bindings, sameBinding)
      );
    case 'app':
      return (
        a.kind === 'app' &&
        p.name === a.name &&
        p.qualifier === a.qualifier &&
        cvEqual(p.cv, a.cv) &&
        p.args.length === a.args.length &&
        p.args.every((sub, idx) =>
          unifyTypeStructure(sub, a.args[idx], paramNames, bindings, sameBinding),
        )
      );
  }
}

function bindTemplateParam(
  name: string,
  deduced: CppTypeTerm,
  bindings: Map<string, CppTypeTerm>,
  sameBinding?: CppUnifyOptions['sameBinding'],
): boolean {
  const existing = bindings.get(name);
  // In Pair<Tag<N>, int[N]> either occurrence can be seen first.
  // Keep the typed deduction so a later Tag<N> still checks the type.
  if (
    existing?.kind === 'named' &&
    deduced.kind === 'named' &&
    (existing.fromArrayBound || deduced.fromArrayBound)
  ) {
    if (existing.qualifier || deduced.qualifier) return false;
    if (canonicalArrayExtent(existing.name) !== canonicalArrayExtent(deduced.name)) return false;
    if (existing.fromArrayBound) bindings.set(name, deduced);
    return true;
  }
  if (!existing) {
    bindings.set(name, deduced);
    return true;
  }
  if (termsEqual(existing, deduced)) return true;
  const common = sameBinding?.(existing, deduced);
  if (!common) return false;
  bindings.set(name, common);
  return true;
}

function substituteSkolems(
  term: CppTypeTerm,
  paramNames: ReadonlySet<string>,
  prefix: string,
): CppTypeTerm {
  switch (term.kind) {
    case 'named':
      if (term.qualifier === '' && paramNames.has(term.name)) {
        return { kind: 'named', name: `${prefix}${term.name}`, qualifier: '', cv: term.cv };
      }
      return term;
    case 'pointer':
      return {
        kind: 'pointer',
        pointee: substituteSkolems(term.pointee, paramNames, prefix),
        cv: term.cv,
      };
    case 'lvalue-ref':
      return {
        kind: 'lvalue-ref',
        target: substituteSkolems(term.target, paramNames, prefix),
      };
    case 'rvalue-ref':
      return {
        kind: 'rvalue-ref',
        target: substituteSkolems(term.target, paramNames, prefix),
      };
    case 'array': {
      const bound =
        term.bound !== null && paramNames.has(term.bound) ? `${prefix}${term.bound}` : term.bound;
      return {
        kind: 'array',
        element: substituteSkolems(term.element, paramNames, prefix),
        bound,
      };
    }
    case 'app':
      return {
        kind: 'app',
        name: term.name,
        qualifier: term.qualifier,
        cv: term.cv,
        args: term.args.map((arg) => substituteSkolems(arg, paramNames, prefix)),
      };
  }
}

export function canUnifyTermSequence(
  patterns: readonly CppTypeTerm[],
  args: readonly CppTypeTerm[],
  paramNames: ReadonlySet<string>,
  adjustCallParam: boolean,
  bindings = new Map<string, CppTypeTerm>(),
): boolean {
  if (patterns.length !== args.length) return false;
  for (let i = 0; i < patterns.length; i++) {
    if (!unifyTerms(patterns[i], args[i], paramNames, bindings, adjustCallParam)) {
      return false;
    }
  }
  return bindings.size === paramNames.size;
}

/**
 * ISO `[temp.class.order]` / `[temp.func.order]`: `a` is strictly more
 * specialized than `b` iff `b` unifies against skolemized `a` and `a` does
 * NOT unify against skolemized `b`.
 */
export function isCppPatternMoreSpecialized(
  aPatterns: readonly string[],
  aParams: ReadonlySet<string>,
  bPatterns: readonly string[],
  bParams: ReadonlySet<string>,
  options?: CppUnifyOptions,
): boolean {
  if (aPatterns.length !== bPatterns.length) return false;
  const aTerms: CppTypeTerm[] = [];
  const bTerms: CppTypeTerm[] = [];
  for (let i = 0; i < aPatterns.length; i++) {
    const ta = parseCppTypeTerm(aPatterns[i], aParams);
    const tb = parseCppTypeTerm(bPatterns[i], bParams);
    if (ta === null || tb === null) return false;
    aTerms.push(ta);
    bTerms.push(tb);
  }
  return moreSpecializedTerms(aTerms, aParams, bTerms, bParams, options?.adjustCallParam === true);
}

function moreSpecializedTerms(
  aTerms: readonly CppTypeTerm[],
  aParams: ReadonlySet<string>,
  bTerms: readonly CppTypeTerm[],
  bParams: ReadonlySet<string>,
  adjust = false,
): boolean {
  const skolemA = aTerms.map((t) => substituteSkolems(t, aParams, '__gn_skolem_a_'));
  const skolemB = bTerms.map((t) => substituteSkolems(t, bParams, '__gn_skolem_b_'));
  const bMatchesA = canUnifyTermSequence(bTerms, skolemA, bParams, adjust);
  if (!bMatchesA) return false;
  const aMatchesB = canUnifyTermSequence(aTerms, skolemB, aParams, adjust);
  return !aMatchesB;
}

function termReferencesInScopeTypeParameter(
  term: CppTypeTerm,
  scopeId: ScopeId,
  scopes: ScopeResolutionIndexes,
): boolean {
  switch (term.kind) {
    case 'named':
      return term.qualifier === '' && bindsTypeParameter(scopeId, term.name, scopes);
    case 'pointer':
      return termReferencesInScopeTypeParameter(term.pointee, scopeId, scopes);
    case 'lvalue-ref':
    case 'rvalue-ref':
      return termReferencesInScopeTypeParameter(term.target, scopeId, scopes);
    case 'array':
      return (
        (term.bound !== null && bindsTypeParameter(scopeId, term.bound, scopes)) ||
        termReferencesInScopeTypeParameter(term.element, scopeId, scopes)
      );
    case 'app':
      return term.args.some((arg) => termReferencesInScopeTypeParameter(arg, scopeId, scopes));
  }
}

interface ParsedPartialSpec {
  readonly def: SymbolDefinition;
  readonly patterns: readonly CppTypeTerm[];
  readonly paramNames: ReadonlySet<string>;
}

export function specializationPatterns(
  rawPatterns: readonly string[],
  paramNames?: TemplateSpelling,
): CppTypeTerm[] | undefined {
  const patterns: CppTypeTerm[] = [];
  for (const raw of rawPatterns) {
    const term = parseCppTypeTerm(raw, paramNames);
    if (term === null) return undefined;
    patterns.push(term);
  }
  return patterns;
}

type ParameterKinds = readonly CppParameterKind[] | undefined;

// Only a declared value parameter converts its arguments before comparison.
// Without a primary declaration, keep the literal type as for template<auto>.
function specializationArguments(args: readonly string[], kinds: ParameterKinds) {
  if (!kinds?.some((kind) => kind !== 'type' && kind !== 'auto')) return args;
  return args.map((raw, i) => {
    const kind = kinds[i];
    // Both sides have the same declared parameter type here. Compare
    // values directly, including types without a C++ literal suffix.
    return kind && kind !== 'type' && kind !== 'auto' ? integerId(raw.trim(), false) : raw;
  });
}

/** sizeof(int) is 4 on LP64 and LLP64 targets. For auto, this 4 is a size_t and no int,
 * so it is written as sizeof(4). */
function withFixedSizes(terms: readonly CppTypeTerm[], kinds: ParameterKinds) {
  return terms.map((term, i) => {
    const kind = kinds?.[i];
    if (!kind || kind === 'type' || term.kind !== 'named') return term;
    const size = measuredSize(term.name);
    if (size === term.name) return term;
    return { ...term, name: kind === 'auto' ? `sizeof(${size})` : size };
  });
}

const TARGET_WIDTHS = new Map([
  ['sizeof(long)', ['4', '8']],
  ['sizeof(wchar_t)', ['2', '4']],
]);

/** Whether the two can be equal because one is an unknown size. Any type without a
 * listed width can have every size except zero, but always the same one. For a
 * template<auto> parameter, 4 is an int and 4ul can have the type of a size. */
function mayEqualSize(
  left: CppTypeTerm,
  right: CppTypeTerm,
  sizes: Map<string, string>,
  isDeduced: boolean,
): boolean {
  if (left.kind !== 'named' || right.kind !== 'named' || left.name === right.name) return false;
  const isSize = (name: string) => name.startsWith('sizeof(');
  const fixed = (name: string) => /^sizeof\((\d+)\)$/.exec(name)?.[1];
  const isOpen = (name: string) => isSize(name) && !fixed(name);
  const [written, other] = isOpen(left.name) ? [left.name, right.name] : [right.name, left.name];
  if (!isOpen(written)) return false;
  if (isOpen(other)) return true;
  // The type of the parameter can follow the expression. An unsigned type is as large
  // as the signed one.
  const size = written.split('\0', 1)[0].replace('(unsigned ', '(');
  const literal = isDeduced ? /^([1-9]\d*)u(?:ll?|z)$/ : /^([1-9]\d*)/;
  const number = fixed(other) ?? literal.exec(other)?.[1];
  const widths = TARGET_WIDTHS.get(size);
  if (!number || (widths && !widths.includes(number))) return false;
  const known = sizes.get(size) ?? number;
  sizes.set(size, known);
  return known === number;
}

/** Whether the pattern matches if its unknown sizes have the wanted values. */
function mayMatchBySize(
  patterns: readonly CppTypeTerm[],
  wanted: readonly CppTypeTerm[],
  kinds: ParameterKinds,
  params: ReadonlySet<string> = new Set(),
): boolean {
  if (patterns.length !== wanted.length) return false;
  const sizes = new Map<string, string>();
  const assumed = patterns.map((term, i) =>
    mayEqualSize(term, wanted[i], sizes, kinds?.[i] === 'auto') ? wanted[i] : term,
  );
  const isOpen = assumed.some((term, i) => term !== patterns[i]);
  return isOpen && canUnifyTermSequence(assumed, wanted, params, false);
}

type SpecializationPatterns = (
  def: SymbolDefinition,
  params?: ReadonlySet<string>,
) => readonly CppTypeTerm[] | undefined;

function collectSpecializations(
  candidates: readonly SymbolDefinition[],
  parsedWanted: readonly CppTypeTerm[],
  patternsFor: SpecializationPatterns,
) {
  // Redeclarations with the same node id represent one specialization.
  const explicit = new Map<string, SymbolDefinition>();
  const partialCandidates: SymbolDefinition[] = [];
  for (const def of candidates) {
    if (def.typeParameters?.length) {
      partialCandidates.push(def);
      continue;
    }
    const patterns = patternsFor(def);
    if (
      patterns?.length === parsedWanted.length &&
      patterns.every((term, index) => termsEqual(term, parsedWanted[index]))
    ) {
      explicit.set(def.nodeId, def);
    }
  }
  return { uniqueExplicit: [...explicit.values()], partialCandidates };
}

/**
 * `ScopeResolver.matchTemplateSpecializations` implementation for C++.
 */
export function matchCppTemplateSpecializations(
  candidates: readonly SymbolDefinition[],
  wantedArgs: readonly string[],
  context: { readonly scopeId: ScopeId; readonly scopes: ScopeResolutionIndexes },
  kinds?: ParameterKinds,
  bind?: (args: readonly CppTypeTerm[]) => readonly SymbolDefinition[] | 'ambiguous' | undefined,
  facts?: (def: SymbolDefinition) => CppTemplateFacts | undefined,
): readonly SymbolDefinition[] | 'ambiguous' {
  if (candidates.length === 0 || wantedArgs.length === 0) return [];

  const parsedWanted: CppTypeTerm[] = [];
  for (const raw of specializationArguments(wantedArgs, kinds)) {
    // The lookup supplies written arguments. `constInt` can be a type name.
    const parsed = parseCppTypeTerm(raw, 'source');
    if (parsed === null) return [];
    if (termReferencesInScopeTypeParameter(parsed, context.scopeId, context.scopes)) {
      // Dependent instantiation inside an enclosing template body (`S<T*>`):
      // actual specialization is unknown until instantiation (`[temp.dep.type]`).
      return [];
    }
    parsedWanted.push(parsed);
  }

  const bound = bind?.(parsedWanted);
  if (bound) return bound;
  const wanted = withFixedSizes(parsedWanted, kinds);
  return matchCppSpecializationTerms(
    candidates,
    wanted,
    (def, params) => {
      // Prefer the source spelling. Guessing where to split a legacy key like
      // `unsignedint` would also change a user-defined identifier with that spelling.
      const written = facts?.(def)?.specializationArguments;
      const args = written ? typeApplicationArguments(written) : def.templateArguments;
      if (args?.length !== parsedWanted.length) return;
      const patterns = specializationPatterns(
        specializationArguments(args, kinds),
        written ? 'source' : params,
      );
      return patterns && withFixedSizes(patterns, kinds);
    },
    // A lookup that sees only a specialization cannot tell whether the parameter
    // is auto. The next one sees the primary template too.
    { comparesSizes: !!kinds, kinds },
  );
}

// Qualified bases already have their aliases and defaults bound. Share
// the same partial ordering without converting their types back to source.
export function matchCppSpecializationTerms(
  candidates: readonly SymbolDefinition[],
  parsedWanted: readonly CppTypeTerm[],
  readPatterns: SpecializationPatterns,
  { comparesSizes = true, kinds }: { comparesSizes?: boolean; kinds?: ParameterKinds } = {},
): readonly SymbolDefinition[] | 'ambiguous' {
  let isOpen = false;
  const patternsFor: SpecializationPatterns = (def, params) => {
    const patterns = readPatterns(def, params);
    isOpen ||= comparesSizes && !!patterns && mayMatchBySize(patterns, parsedWanted, kinds, params);
    return patterns;
  };
  // 1. Explicit full specializations (`template<> struct S<int*>`) take precedence.
  const { uniqueExplicit, partialCandidates } = collectSpecializations(
    candidates,
    parsedWanted,
    patternsFor,
  );
  if (uniqueExplicit.length === 1) return uniqueExplicit;
  if (uniqueExplicit.length > 1) return 'ambiguous';

  // 2. Partial specializations: unify pattern against concrete `parsedWanted`.
  const matchingPartials: ParsedPartialSpec[] = [];
  const seenPartialIds = new Set<string>();
  // Only bind partial patterns when there is no explicit match. An
  // unsupported partial must not invalidate a higher-priority definition.
  for (const def of partialCandidates) {
    if (seenPartialIds.has(def.nodeId)) continue;
    const paramNames = new Set(def.typeParameters?.map((p) => p.name));
    const patterns = patternsFor(def, paramNames);
    if (patterns?.length !== parsedWanted.length) continue;
    if (canUnifyTermSequence(patterns, parsedWanted, paramNames, false)) {
      seenPartialIds.add(def.nodeId);
      matchingPartials.push({ def, patterns, paramNames });
    }
  }

  // A specialization with that size would be a better match than any of these.
  return isOpen ? 'ambiguous' : selectPartialSpecialization(matchingPartials);
}

function selectPartialSpecialization(
  matchingPartials: readonly ParsedPartialSpec[],
): readonly SymbolDefinition[] | 'ambiguous' {
  // Only an empty match set permits primary-template fallback. A tie makes
  // the instantiation ill-formed even if the primary supplies the member.
  if (matchingPartials.length === 0) return [];
  if (matchingPartials.length === 1) return [matchingPartials[0].def];

  // 3. Partial ordering (`[temp.class.order]`): accept only a unique partial
  // specialization that is strictly more specialized than every other match.
  const undominated = matchingPartials.filter(
    (candidate) =>
      !matchingPartials.some(
        (other) =>
          other !== candidate &&
          moreSpecializedTerms(
            other.patterns,
            other.paramNames,
            candidate.patterns,
            candidate.paramNames,
          ),
      ),
  );

  if (undominated.length !== 1) return 'ambiguous';
  const winner = undominated[0];
  const dominatesAll = matchingPartials.every(
    (other) =>
      other === winner ||
      moreSpecializedTerms(winner.patterns, winner.paramNames, other.patterns, other.paramNames),
  );
  return dominatesAll ? [winner.def] : 'ambiguous';
}
