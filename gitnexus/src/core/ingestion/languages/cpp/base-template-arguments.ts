import type { SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { parameterDelimiters, syntaxOffsets } from '../../utils/type-parameters.js';
import { combineCppCv, type CppImplicitObject } from './implicit-object.js';
import { CPP_FUNDAMENTAL_POINTEE } from './interpret.js';
import { parseCppTypeTerm, type CppTypeTerm, type CvFlag } from './template-specialization.js';

// An argument comes from the object declaration, a base specifier, or the
// qualifier at the call site (no origin). Each has a different lookup scope.
type Origin = TypeRef | SymbolDefinition | undefined;
export type ResolveArgument = (name: string, origin: Origin) => string | undefined;
interface Argument {
  readonly id: string;
  readonly cv: CppImplicitObject['cv'];
}
export type ArgumentList = readonly (Argument | undefined)[];
type Term = CppTypeTerm | { readonly kind: 'constant'; readonly text: string };

// A character literal can itself contain a comma. Keep opaque constant
// expressions such as sizeof("a :: b") intact, but never compare an
// unsupported expression containing a potentially scope-dependent name.
function parseList(list: string): readonly Term[] | null {
  if (list === '<>') return [];
  const terms: Term[] = [];
  let start = 1;
  for (const end of parameterDelimiters(list, start)) {
    const text = list.slice(start, end).trim();
    if (!text) return null;
    const term = parseCppTypeTerm(text);
    if (term) terms.push(term);
    else {
      const code = Array.from(syntaxOffsets(text), (i) => text[i]).join('');
      const names = code.match(/[A-Za-z_]\w*/g) ?? [];
      if (names.some((name) => name !== 'sizeof' && !CPP_FUNDAMENTAL_POINTEE.test(name)))
        return null;
      terms.push({ kind: 'constant', text });
    }
    if (list[end] === '>') return end === list.length - 1 ? terms : null;
    start = end + 1;
  }
  return null;
}

// Only parsed syntax is reusable. Rebind names at the caller or declaration
// on every comparison, even when two files use the same spelling.
const syntaxByPass = new WeakMap<ScopeResolutionIndexes, Map<string, readonly Term[] | null>>();

function parseArguments(list: string, scopes: ScopeResolutionIndexes) {
  let cache = syntaxByPass.get(scopes);
  if (!cache) {
    cache = new Map();
    syntaxByPass.set(scopes, cache);
  }
  let parsed = cache.get(list);
  if (parsed === undefined) {
    parsed = parseList(list);
    cache.set(list, parsed);
  }
  return parsed;
}

function qualify(arg: Argument | undefined, flags: ReadonlySet<CvFlag>): Argument | undefined {
  if (!arg || !flags.size) return arg;
  let cv = arg.cv;
  for (const flag of flags) cv = combineCppCv(cv, flag);
  return { id: arg.id, cv };
}

function qualifiedName(term: Extract<CppTypeTerm, { name: string }>) {
  const prefix = term.qualifier;
  if (!prefix || prefix === '::') return prefix + term.name;
  return prefix + '::' + term.name;
}

/** Compare only explicit template qualifiers. Intern compound arguments for
 * this one lookup so e.g. D<T> : B<Pair<T, T>> cannot double the size of the
 * substituted type at every hop. No state is shared between instantiations. */
export function templateArgumentKeys(scopes: ScopeResolutionIndexes, resolve: ResolveArgument) {
  let compounds: Map<string, string> | undefined;
  function compound(name: string, args: ArgumentList): Argument | undefined {
    if (args.includes(undefined)) return;
    compounds ??= new Map();
    const key = JSON.stringify([name, args]);
    let id = compounds.get(key);
    if (!id) {
      id = '#' + compounds.size;
      compounds.set(key, id);
    }
    return { id, cv: 'none' };
  }

  function substitute(list: string, origin?: Origin, actual?: ArgumentList) {
    const parsed = parseArguments(list, scopes);
    if (!parsed) return;
    const params = origin && 'nodeId' in origin ? origin.typeParameters : undefined;
    function lookup(name: string): Argument | undefined {
      const position = params?.findIndex((param) => param.name === name) ?? -1;
      if (position >= 0) return actual?.[position];
      if (
        CPP_FUNDAMENTAL_POINTEE.test(name) ||
        name === 'true' ||
        name === 'false' ||
        /^-?\d/.test(name)
      )
        return { id: name, cv: 'none' };
      const id = resolve(name, origin);
      return id ? { id, cv: 'none' } : undefined;
    }
    function key(term: Term): Argument | undefined {
      switch (term.kind) {
        case 'constant':
          return { id: term.text, cv: 'none' };
        case 'named':
          return qualify(lookup(qualifiedName(term)), term.cv);
        case 'app': {
          const template = lookup(qualifiedName(term));
          return template && qualify(compound(template.id, term.args.map(key)), term.cv);
        }
        case 'pointer':
          return qualify(compound('*', [key(term.pointee)]), term.cv);
        case 'lvalue-ref':
        case 'rvalue-ref':
          return compound(term.kind, [key(term.target)]);
        case 'array':
          return compound(
            '[]',
            term.bound ? [key(term.element), lookup(term.bound)] : [key(term.element)],
          );
      }
    }
    return parsed.map(key);
  }

  return (
    owner: SymbolDefinition,
    list: string | undefined,
    origin?: Origin,
    actual?: ArgumentList,
  ): ArgumentList | undefined => {
    if (!list) return;
    const args = substitute(list, origin, actual);
    const params = owner.typeParameters;
    if (!args || !params) return args;
    // Defaults belong to the class declaration and can name earlier arguments.
    for (let i = args.length; i < params.length; i++) {
      const fallback = params[i].defaultType;
      if (!fallback) return;
      args.push(substitute('<' + fallback + '>', owner, args)?.[0]);
    }
    return args;
  };
}

export function sameTemplateArguments(wanted: ArgumentList, actual?: ArgumentList) {
  return (
    actual?.length === wanted.length &&
    wanted.every((arg, i) => arg && arg.id === actual[i]?.id && arg.cv === actual[i]?.cv)
  );
}
