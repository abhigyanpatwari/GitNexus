import type { SymbolDefinition } from 'gitnexus-shared';
import { typeSpelling } from './arity-metadata.js';
import {
  argumentTerms,
  templateArgumentKeys,
  type ArgumentShapes,
  type ResolveArgument,
  type TemplateDefinitions,
} from './base-template-arguments.js';
import { CPP_FUNDAMENTAL_POINTEE } from './interpret.js';
import {
  cppDependentReturnType,
  cppTemplateTokens,
  type CppTemplateFacts,
} from './template-parameters.js';
import { canonicalCppTypeTerm } from './template-specialization.js';

const TYPE_KEYWORD =
  /^(?:const|volatile|typename|template|class|struct|union|enum|sizeof|alignof|noexcept|decltype|true|false|nullptr)$/;

const BUILTIN_WORD = /^(?:signed|unsigned|short|long|int|char|double)$/;

interface ReturnTypeLookup {
  readonly definitions: TemplateDefinitions;
  /** A type's identity, an alias to expand, or nothing for a name that stays unknown. */
  readonly resolve: ResolveArgument;
  readonly facts: (owner: SymbolDefinition) => CppTemplateFacts | undefined;
  readonly nameOf?: (id: string) => string;
}

export interface CppReturnType {
  readonly type: string;
  /** The names that can still stand for any other type. Two types are only
   * comparable if they leave the same names open. */
  readonly open: string;
}

export interface CppReturnIdentity {
  /** Present if every part of the type could be read. */
  readonly structure?: CppReturnType;
  readonly text: CppReturnType;
}

/** Whether two declarations can return the same type. An open name matches anything,
 * and a using directive can supply the std:: that one of them writes. */
export function possiblySameReturnType(a: CppReturnType, b: CppReturnType) {
  const names = new Set([...a.open.split(','), ...b.open.split(',')]);
  const tokensOf = ({ type }: CppReturnType) => type.match(/[<>,*&()[\]]|[^\s<>,*&()[\]]+/g) ?? [];
  const isOpen = (token = '') => token.startsWith('?') && names.has(token.slice(1));
  const plain = (token = '') => token.replace(/^\?(?:::)?std::/, '?');
  const [left, right] = [tokensOf(a), tokensOf(b)];
  const isSame = (i: number) => plain(left.at(i)) === plain(right.at(i));
  const length = Math.max(left.length, right.length);
  let start = 0;
  while (start < length && isSame(start)) start++;
  if (start === length) return true;
  if (a.open === b.open) return false;
  // R* is never equal to S&, whatever R and S are.
  let end = -1;
  while (-end <= length && isSame(end)) end--;
  const isIndirection = (token = '') => token === '*' || token === '&';
  if (isIndirection(left.at(end)) && isIndirection(right.at(end))) return false;
  return isOpen(left[start]) || isOpen(right[start]);
}

/** Compare the declarations of one signature by structure. If one of them
 * cannot be read, compare all of them by the names and tokens they use. */
export function comparableReturnTypes(types: readonly CppReturnIdentity[]) {
  const structures = types.flatMap(({ structure }) => structure ?? []);
  return structures.length === types.length ? structures : types.map(({ text }) => text);
}

/** Each name that lookup starts from, with any qualified rest. */
function* writtenNames(tokens: readonly (readonly [string, boolean])[]) {
  for (let i = 0; i < tokens.length; i++) {
    const start = i;
    // After a template-id, :: continues its type instead of a global name.
    if (tokens[i][0] === '::' && tokens[i][1] && tokens[i - 1]?.[0] !== '>') i++;
    const [first, bindable] = tokens[i] ?? ['', false];
    if (!/^[_\p{XID_Start}]/u.test(first) || TYPE_KEYWORD.test(first)) continue;
    if (!bindable && i === start) continue;
    while (tokens[i + 1]?.[0] === '::') i += 2;
    const path = tokens.slice(start, i + 1).map(([token]) => token);
    yield { start, end: i + 1, name: path.join(''), applied: tokens[i + 1]?.[0] === '<' };
  }
}

const CLOSING: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}', '<': '>' };
/** The offset after a bracketed list, or after only its first element. */
function listEnd(tokens: readonly string[], start: number, first: boolean) {
  const open: string[] = [];
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];
    if (CLOSING[token]) open.push(CLOSING[token]);
    else if (first && token === ',' && open.length === 1) return i;
    else if (open.includes(token) && (token !== '>' || open.at(-1) === '>')) {
      // A < that is still open inside parentheses was a comparison.
      open.length = open.lastIndexOf(token);
      if (!open.length) return i;
    }
  }
  return tokens.length;
}

/** The templates that the condition of enable_if_t<is_integral_v<T>, R> or an
 * operand of decltype names. A different template there is a different condition.
 * Anywhere else, a template of an unknown header can be an alias of another. */
function conditionNames(value: string) {
  const tokens = Array.from(cppTemplateTokens(value));
  const text = tokens.map(([token]) => token);
  const names = new Set<string>();
  const named = [...writtenNames(tokens)];
  for (const [i, token] of text.entries()) {
    const condition = /^enable_if(?:_[tc])?$/.test(token) && text[i + 1] === '<';
    if (!condition && token !== 'decltype') continue;
    const end = listEnd(text, i + 1, condition);
    for (const { start, name } of named) if (start > i && start < end) names.add(name);
  }
  return names;
}

/** Look up each name where it is written, and collect the ones that stay open. */
function returnTypeNames(
  owner: SymbolDefinition,
  conditionsIn: (origin: Parameters<ResolveArgument>[1]) => ReadonlySet<string> | undefined,
  resolve: ResolveArgument,
  open: Set<string>,
): ResolveArgument {
  const slots = new Map<string, string>(
    owner.typeParameters?.map(({ name }, i) => [name, '$' + i]),
  );
  return (name, origin, role) => {
    if (typeof role === 'object') return resolve(name, origin, role);
    const written = origin === owner;
    // The name of !is_integral_v<T> starts with its operator.
    const condition =
      role === 'template' && conditionsIn(origin)?.has(name.replace(/^[^:_\p{XID_Start}]+/u, ''));
    const [first, ...rest] = name.split('::');
    const slot = written && slots.get(first);
    if (slot) return [slot, ...rest].join('::');
    const found = resolve(name, origin, role);
    if (found !== undefined) return found;
    if (!condition) open.add(name);
    return '?' + name;
  };
}

/** Write unsigned int in one way, but keep the words of a string literal. */
function spellBuiltins(text: string[], tokens: readonly (readonly [string, boolean])[]) {
  let words: number[] = [];
  const join = () => {
    const [first] = words;
    if (first === undefined) return;
    const type = typeSpelling(words.map((i) => text[i]).join(' '));
    for (const i of words) text[i] = i === first ? type : '';
    words = [];
  };
  for (const [i, [token, isCode]] of tokens.entries()) {
    if (isCode && BUILTIN_WORD.test(token)) words.push(i);
    else join();
  }
  join();
}

// An expression such as !is_integral_v<T> has no structure to compare. Its
// tokens still distinguish two conditions, except where a name can be an alias.
function expressionType(
  value: string,
  owner: SymbolDefinition,
  resolve: ResolveArgument,
  open: Set<string>,
  aliased: (name: string) => string | undefined,
  nameOf: (id: string) => string,
) {
  // C++20 lets a declaration omit typename, so its definition can differ here.
  const tokens = Array.from(cppTemplateTokens(value)).filter(
    ([token, isCode]) => !isCode || token !== 'typename',
  );
  const text = tokens.map(([token]) => token);
  spellBuiltins(text, tokens);
  for (const { start, end, name, applied } of writtenNames(tokens)) {
    if (CPP_FUNDAMENTAL_POINTEE.test(name)) continue;
    const found = resolve(name, owner, applied ? 'template' : undefined);
    const known = typeof found === 'string' ? nameOf(found) : !applied && aliased(name);
    if (!known) open.add(name);
    text.fill('', start, end);
    text[start] = known || '?' + name;
    // An alias of unsigned int can stand for unsigned.
    if (known && CPP_FUNDAMENTAL_POINTEE.test(known)) text[start] = typeSpelling(known);
  }
  return text.filter(Boolean).join(' ');
}

function nameList(names: ReadonlySet<string>) {
  return [...names].sort((a, b) => a.localeCompare(b)).join();
}

/** Identify the return type of a function template as far as names resolve at
 * its declaration. R from an unknown header can be an alias of any type. */
export function cppReturnTypeIdentity(
  value: string,
  owner: SymbolDefinition,
  isValue: (slot: number) => boolean,
  { definitions, resolve, facts, nameOf = (id) => id }: ReturnTypeLookup,
): CppReturnIdentity {
  const params = owner.typeParameters?.map(({ name }) => name);
  const dependent = !!cppDependentReturnType(value, params);
  const shapes: ArgumentShapes = new Map();
  const actual = params?.map((_, i) => ({
    id: '$' + i,
    cv: 'none' as const,
    ...(isValue(i) && { isValue: true as const }),
  }));
  const open = new Set<string>();
  // An alias for enable_if_t has the condition in its own target.
  const conditionsIn: Parameters<typeof returnTypeNames>[1] = (origin) => {
    if (!dependent) return;
    if (origin === owner) return conditionNames(value);
    const target = origin && 'declaredType' in origin && origin.declaredType;
    return target ? conditionNames(target) : undefined;
  };
  const names = returnTypeNames(owner, conditionsIn, resolve, open);
  const argumentsOf = templateArgumentKeys(definitions, names, facts, shapes);
  const args = argumentsOf(undefined, '<' + value + '>', owner, actual);
  const term = args && argumentTerms(args, shapes, nameOf)?.[0];
  // A concrete type we cannot read could be equal to any other type.
  if (!term && !dependent) {
    const open = value.replaceAll(/\P{XID_Continue}+/gu, '_');
    return { text: { type: '?' + open, open } };
  }
  const unread = new Set<string>();
  const written = returnTypeNames(owner, conditionsIn, resolve, unread);
  const aliasedArguments = templateArgumentKeys(definitions, written, facts, shapes);
  const aliased = (name: string) => {
    const target = aliasedArguments(undefined, '<' + name + '>', owner, actual);
    const [term] = (target && argumentTerms(target, shapes, nameOf)) ?? [];
    // The tokens of const S or S* depend on how the other declaration writes it.
    return term?.kind === 'named' && !term.cv.size ? term.name : undefined;
  };
  const type = expressionType(value, owner, written, unread, aliased, nameOf);
  return {
    structure: term && { type: canonicalCppTypeTerm(term), open: nameList(open) },
    text: { type, open: nameList(unread) },
  };
}
