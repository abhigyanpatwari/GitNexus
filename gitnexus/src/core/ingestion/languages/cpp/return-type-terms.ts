import type { SymbolDefinition } from 'gitnexus-shared';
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
    if (tokens[i][0] === '::' && tokens[i - 1]?.[0] !== '>') i++;
    const [first, bindable] = tokens[i] ?? ['', false];
    if (!/^[_\p{XID_Start}]/u.test(first) || TYPE_KEYWORD.test(first)) continue;
    if (!bindable && i === start) continue;
    while (tokens[i + 1]?.[0] === '::') i += 2;
    const path = tokens.slice(start, i + 1).map(([token]) => token);
    yield { start, end: i + 1, name: path.join(''), applied: tokens[i + 1]?.[0] === '<' };
  }
}

/** Look up each name where it is written, and collect the ones that stay
 * open. Inside a dependent type such as enable_if_t<is_integral_v<T>>, a
 * different template is a different condition rather than a possible alias. */
function returnTypeNames(
  owner: SymbolDefinition,
  dependent: boolean,
  resolve: ResolveArgument,
  open: Set<string>,
): ResolveArgument {
  const slots = new Map(owner.typeParameters?.map(({ name }, i) => [name, '$' + i]));
  let head = true;
  return (name, origin, role) => {
    if (typeof role === 'object') return resolve(name, origin, role);
    const written = origin === owner;
    const condition = role === 'template' && dependent && written && !head;
    head = false;
    const [first, ...rest] = name.split('::');
    const slot = written && slots.get(first);
    if (slot) return [slot, ...rest].join('::');
    const found = resolve(name, origin, role);
    if (found !== undefined) return found;
    if (!condition) open.add(name);
    return '?' + name;
  };
}

// An expression such as !is_integral_v<T> has no structure to compare. Its
// tokens still distinguish two conditions, except where a name can be an alias.
function expressionType(
  value: string,
  owner: SymbolDefinition,
  resolve: ResolveArgument,
  open: Set<string>,
  nameOf: (id: string) => string,
) {
  const tokens = Array.from(cppTemplateTokens(value));
  const text = tokens.map(([token]) => token);
  for (const { start, end, name, applied } of writtenNames(tokens)) {
    if (CPP_FUNDAMENTAL_POINTEE.test(name)) continue;
    const found = resolve(name, owner, applied ? 'template' : undefined);
    if (typeof found !== 'string') {
      open.add(name);
      continue;
    }
    text.fill('', start, end);
    text[start] = nameOf(found);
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
  const names = returnTypeNames(owner, dependent, resolve, open);
  const argumentsOf = templateArgumentKeys(definitions, names, facts, shapes);
  const args = argumentsOf(undefined, '<' + value + '>', owner, actual);
  const term = args && argumentTerms(args, shapes, nameOf)?.[0];
  // A concrete type we cannot read could be equal to any other type.
  if (!term && !dependent) return { text: { type: value, open: value } };
  const unread = new Set<string>();
  const written = returnTypeNames(owner, dependent, resolve, unread);
  const type = expressionType(value, owner, written, unread, nameOf);
  return {
    structure: term && { type: canonicalCppTypeTerm(term), open: nameList(open) },
    text: { type, open: nameList(unread) },
  };
}
