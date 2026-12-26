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
import {
  canonicalArrayExtent,
  characterId,
  integerId,
  splitIntegerArgument,
} from './integer-literal.js';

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

const VALID_SIMPLE_NAME_RE = /^[A-Za-z_]\w*$/;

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

/**
 * Parse a C++ template-argument type/value spelling into a structured term.
 * Returns `null` for dependent member types (`typename T::U`), `decltype(...)`,
 * pack expansions (`Ts...`), function types, or malformed tokens.
 *
 * `knownParamNames` enables exact recovery of whitespace-squeezed declaration
 * tokens (`def.templateArguments` stores `'constT*'` for `S<const T*>`).
 */
export function parseCppTypeTerm(
  raw: string,
  knownParamNames?: ReadonlySet<string>,
): CppTypeTerm | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (
    trimmed.includes('...') ||
    /\b(?:typename|decltype)\b/.test(trimmed) ||
    hasTopLevelParens(trimmed)
  ) {
    return null;
  }
  return parseDeclaratorTerm(trimmed, knownParamNames);
}

function parseDeclaratorTerm(
  text: string,
  knownParamNames?: ReadonlySet<string>,
): CppTypeTerm | null {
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

function parseArrayTerm(s: string, knownParamNames?: ReadonlySet<string>): CppTypeTerm | null {
  const openIdx = findMatchingOpenBracket(s, s.length - 1);
  if (openIdx <= 0) return null;
  const boundRaw = s.slice(openIdx + 1, -1).trim();
  const element = parseDeclaratorTerm(s.slice(0, openIdx), knownParamNames);
  if (element === null) return null;
  if (
    boundRaw.length > 0 &&
    !VALID_SIMPLE_NAME_RE.test(boundRaw) &&
    !splitIntegerArgument(boundRaw)
  ) {
    return null;
  }
  return { kind: 'array', element, bound: boundRaw ? canonicalArrayExtent(boundRaw) : null };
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

function parseBaseTerm(text: string, knownParamNames?: ReadonlySet<string>): CppTypeTerm | null {
  const { core, cv: baseCv } = extractTopLevelSpecifiers(text, knownParamNames);
  if (core.length === 0) return null;
  const cv = baseCv;

  const { qualifier, tail } = splitTopLevelQualifier(core);
  const ltIdx = findTopLevelChar(tail, '<');
  if (ltIdx >= 0) return parseTemplateApplication(tail, ltIdx, qualifier, cv, knownParamNames);

  const literal = qualifier === '' && splitIntegerArgument(tail);
  if (literal) {
    return { kind: 'named', name: integerId(tail, true, literal), qualifier: '', cv };
  }
  if (!qualifier && tail.startsWith("'")) {
    const name = characterId(tail, true);
    return name ? { kind: 'named', name, qualifier, cv } : null;
  }

  const normalizedMultiWord = tail.replace(/\s+/g, ' ').trim();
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
  knownParamNames?: ReadonlySet<string>,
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
  knownParamNames?: ReadonlySet<string>,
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

  // Recover squeezed cv prefixes/suffixes (`constT`, `constint`, `conststd::string`)
  // emitted by `scope-extractor`'s whitespace-squeezed `templateArguments`.
  let core = kept.join(' ').trim();
  if (!core.includes(' ')) {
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

function splitTopLevelQualifier(text: string): { qualifier: string; tail: string } {
  let angleDepth = 0;
  let lastSep = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '<') angleDepth++;
    else if (ch === '>' && angleDepth > 0) angleDepth--;
    else if (angleDepth === 0 && ch === ':' && text[i + 1] === ':') {
      lastSep = i;
      i++;
    }
  }
  if (lastSep < 0) return { qualifier: '', tail: text.trim() };
  return {
    // The global namespace is itself a qualifier. Only a bare name
    // can bind a template parameter with the same spelling.
    qualifier: lastSep === 0 ? '::' : text.slice(0, lastSep).replace(/\s+/g, ''),
    tail: text.slice(lastSep + 2).trim(),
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
    case 'array':
      return `${canonicalCppTypeTerm(term.element)}[${term.bound ?? ''}]`;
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

export interface CppUnifyOptions {
  /**
   * Apply function-call `[temp.deduct.call]` top-level parameter/argument
   * adjustments (reference unwrap, cv qualification conversion on `const T&`,
   * top-level cv decay on by-value parameters). Leave `false` (default) for
   * class partial specialization matching (`[temp.class.spec.match]`), where
   * `S<int>` does NOT match `S<const T&>` or `S<const T>`.
   */
  readonly adjustCallParam?: boolean;
}

export function unifyCppTypePattern(
  patternRaw: string,
  argRaw: string,
  paramNames: ReadonlySet<string>,
  bindings: Map<string, CppTypeTerm>,
  options?: CppUnifyOptions,
): boolean {
  const pattern = parseCppTypeTerm(patternRaw, paramNames);
  const arg = parseCppTypeTerm(argRaw);
  if (pattern === null || arg === null) return false;
  return unifyTerms(pattern, arg, paramNames, bindings, options?.adjustCallParam === true);
}

function unifyTerms(
  pattern: CppTypeTerm,
  arg: CppTypeTerm,
  paramNames: ReadonlySet<string>,
  bindings: Map<string, CppTypeTerm>,
  adjustCallParam: boolean,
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
        return bindTemplateParam(target.name, deduced, bindings);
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

  return unifyTypeStructure(p, a, paramNames, bindings);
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
): boolean {
  // Template parameter leaf (`T`, `const T`, `volatile T`).
  if (p.kind === 'named' && p.qualifier === '' && paramNames.has(p.name)) {
    const argCv = termTopLevelCv(a);
    if (!cvSubset(p.cv, argCv)) return false;
    const deduced = stripTermTopLevelCv(a, p.cv);
    return bindTemplateParam(p.name, deduced, bindings);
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
        unifyTypeStructure(p.pointee, a.pointee, paramNames, bindings)
      );
    case 'lvalue-ref':
      return (
        a.kind === 'lvalue-ref' && unifyTypeStructure(p.target, a.target, paramNames, bindings)
      );
    case 'rvalue-ref':
      return (
        a.kind === 'rvalue-ref' && unifyTypeStructure(p.target, a.target, paramNames, bindings)
      );
    case 'array':
      return (
        a.kind === 'array' &&
        unifyArrayBounds(p.bound, a.bound, paramNames, bindings) &&
        unifyTypeStructure(p.element, a.element, paramNames, bindings)
      );
    case 'app':
      return (
        a.kind === 'app' &&
        p.name === a.name &&
        p.qualifier === a.qualifier &&
        cvEqual(p.cv, a.cv) &&
        p.args.length === a.args.length &&
        p.args.every((sub, idx) => unifyTypeStructure(sub, a.args[idx], paramNames, bindings))
      );
  }
}

function bindTemplateParam(
  name: string,
  deduced: CppTypeTerm,
  bindings: Map<string, CppTypeTerm>,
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
  if (existing !== undefined) return termsEqual(existing, deduced);
  bindings.set(name, deduced);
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

function canUnifyTermSequence(
  patterns: readonly CppTypeTerm[],
  args: readonly CppTypeTerm[],
  paramNames: ReadonlySet<string>,
  adjustCallParam: boolean,
): boolean {
  if (patterns.length !== args.length) return false;
  const bindings = new Map<string, CppTypeTerm>();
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
  const adjust = options?.adjustCallParam === true;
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
  readonly rawPatterns: readonly string[];
  readonly paramNames: ReadonlySet<string>;
}

function specializationPatterns(
  rawPatterns: readonly string[],
  paramNames: ReadonlySet<string>,
): CppTypeTerm[] | undefined {
  const patterns: CppTypeTerm[] = [];
  for (const raw of rawPatterns) {
    const term = parseCppTypeTerm(raw, paramNames);
    if (term === null) return undefined;
    patterns.push(term);
  }
  return patterns;
}

type ParameterKinds = readonly ('type' | 'value' | 'auto')[] | undefined;

// Only a declared value parameter converts its arguments before comparison.
// Without a primary declaration, keep the literal type as for template<auto>.
function specializationArguments(args: readonly string[], kinds: ParameterKinds) {
  if (!kinds?.includes('value')) return args;
  return args.map((raw, i) => (kinds[i] === 'value' ? integerId(raw.trim(), false) : raw));
}

function collectSpecializations(
  candidates: readonly SymbolDefinition[],
  parsedWanted: readonly CppTypeTerm[],
  kinds: ParameterKinds,
) {
  // Redeclarations with the same node id represent one specialization.
  const explicit = new Map<string, SymbolDefinition>();
  const partialCandidates: ParsedPartialSpec[] = [];
  for (const def of candidates) {
    if (def.templateArguments?.length !== parsedWanted.length) continue;
    const defArgs = specializationArguments(def.templateArguments, kinds);

    const typeParams = def.typeParameters;
    if (typeParams === undefined || typeParams.length === 0) {
      const matches = defArgs.every((raw, index) => {
        const term = parseCppTypeTerm(raw);
        return term !== null && termsEqual(term, parsedWanted[index]);
      });
      if (matches) explicit.set(def.nodeId, def);
      continue;
    }

    const paramNames = new Set(typeParams.map((p) => p.name));
    const patterns = specializationPatterns(defArgs, paramNames);
    if (patterns) partialCandidates.push({ def, patterns, rawPatterns: defArgs, paramNames });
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
): readonly SymbolDefinition[] | 'ambiguous' {
  if (candidates.length === 0 || wantedArgs.length === 0) return [];

  const parsedWanted: CppTypeTerm[] = [];
  for (const raw of specializationArguments(wantedArgs, kinds)) {
    const parsed = parseCppTypeTerm(raw);
    if (parsed === null) return [];
    if (termReferencesInScopeTypeParameter(parsed, context.scopeId, context.scopes)) {
      // Dependent instantiation inside an enclosing template body (`S<T*>`):
      // actual specialization is unknown until instantiation (`[temp.dep.type]`).
      return [];
    }
    parsedWanted.push(parsed);
  }

  // 1. Explicit full specializations (`template<> struct S<int*>`) take precedence.
  const { uniqueExplicit, partialCandidates } = collectSpecializations(
    candidates,
    parsedWanted,
    kinds,
  );
  if (uniqueExplicit.length === 1) return uniqueExplicit;
  if (uniqueExplicit.length > 1) return 'ambiguous';

  // 2. Partial specializations: unify pattern against concrete `parsedWanted`.
  const matchingPartials: ParsedPartialSpec[] = [];
  const seenPartialIds = new Set<string>();
  for (const spec of partialCandidates) {
    if (seenPartialIds.has(spec.def.nodeId)) continue;
    if (canUnifyTermSequence(spec.patterns, parsedWanted, spec.paramNames, false)) {
      seenPartialIds.add(spec.def.nodeId);
      matchingPartials.push(spec);
    }
  }

  return selectPartialSpecialization(matchingPartials);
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
          isCppPatternMoreSpecialized(
            other.rawPatterns,
            other.paramNames,
            candidate.rawPatterns,
            candidate.paramNames,
          ),
      ),
  );

  if (undominated.length !== 1) return 'ambiguous';
  const winner = undominated[0];
  const dominatesAll = matchingPartials.every(
    (other) =>
      other === winner ||
      isCppPatternMoreSpecialized(
        winner.rawPatterns,
        winner.paramNames,
        other.rawPatterns,
        other.paramNames,
      ),
  );
  return dominatesAll ? [winner.def] : 'ambiguous';
}
