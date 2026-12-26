import type { SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { parameterDelimiters, syntaxOffsets } from '../../utils/type-parameters.js';
import { combineCppCv, type CppImplicitObject } from './implicit-object.js';
import {
  canonicalArrayExtent,
  integerLiteralValue,
  splitIntegerArgument,
} from './integer-literal.js';
import { CPP_FUNDAMENTAL_POINTEE } from './interpret.js';
import { parseCppTypeTerm, type CppTypeTerm, type CvFlag } from './template-specialization.js';

// An argument comes from the object declaration, a base specifier, or the
// qualifier at the call site (no origin). Each has a different lookup scope.
type Origin = TypeRef | SymbolDefinition | undefined;
// A compound alias must be expanded where it was declared, in the same
// interning table as the written template arguments.
export type ResolveArgument = (
  name: string,
  origin: Origin,
  role?: 'receiver',
) => string | SymbolDefinition | undefined;
interface Argument {
  readonly id: string;
  readonly cv: CppImplicitObject['cv'];
  readonly reference?: 'lvalue-ref' | 'rvalue-ref';
}
export type ArgumentList = readonly (Argument | undefined)[];
type Term = CppTypeTerm | { readonly kind: 'constant'; readonly text: string };
// One lookup can alternate between defaults and aliases in incomplete code.
const MAX_DECLARATION_EXPANSIONS = 128;

// Keep the suffix for a deduced parameter. Larger unsuffixed literals can
// also deduce different types in different radices, depending on the ABI.
function integerId(text: string, deduced: boolean): string {
  if (!deduced && text === 'true') return '1';
  if (!deduced && text === 'false') return '0';
  const literal = splitIntegerArgument(text);
  if (!literal) return text;
  const value = integerLiteralValue(literal.digits);
  if (value === undefined || (deduced && value > 0x7fffffffn)) return text;
  const negative = value !== 0n && text.startsWith('-');
  const suffix = literal.suffix.toLowerCase();
  if (negative && suffix.includes('u')) return text;
  return (negative ? '-' : '') + value + (deduced ? suffix : '');
}

function constantTerm(text: string): Term | undefined {
  if (!splitIntegerArgument(text)) {
    const code = Array.from(syntaxOffsets(text), (i) => text[i]).join('');
    const names = code.match(/[A-Za-z_]\w*/g) ?? [];
    if (names.some((name) => name !== 'sizeof' && !CPP_FUNDAMENTAL_POINTEE.test(name))) return;
  }
  return { kind: 'constant', text };
}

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
    const term = parseCppTypeTerm(text) ?? constantTerm(text);
    if (!term) return null;
    terms.push(term);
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
  if (!arg || arg.reference || !flags.size) return arg;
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
export function templateArgumentKeys(
  scopes: ScopeResolutionIndexes,
  resolve: ResolveArgument,
  deduced: (owner: SymbolDefinition, index: number) => boolean,
) {
  let compounds: Map<string, string> | undefined;
  let expanding: Set<string> | undefined;
  let aliases: Map<string, Argument | undefined> | undefined;
  let remaining = MAX_DECLARATION_EXPANSIONS;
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

  function aliasArgument(def: SymbolDefinition): Argument | undefined {
    if (!def.declaredType) return;
    if (aliases?.has(def.nodeId)) return aliases.get(def.nodeId);
    if (--remaining < 0) return;
    aliases ??= new Map();
    // Keep cycles unresolved and bound recursion through nested declarations.
    aliases.set(def.nodeId, undefined);
    const args = substitute('<' + def.declaredType + '>', def);
    const result = args?.length === 1 ? args[0] : undefined;
    aliases.set(def.nodeId, result);
    return result;
  }

  function substitute(
    list: string,
    origin?: Origin,
    actual?: ArgumentList,
  ): (Argument | undefined)[] | undefined {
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
        /^[+-]?\d/.test(name)
      )
        return { id: name, cv: 'none' };
      const resolved = resolve(name, origin);
      if (!resolved) return;
      return typeof resolved === 'string' ? { id: resolved, cv: 'none' } : aliasArgument(resolved);
    }
    function key(term: Term): Argument | undefined {
      switch (term.kind) {
        case 'constant':
          return { id: term.text, cv: 'none' };
        case 'named':
          return qualify(lookup(qualifiedName(term)), term.cv);
        case 'app': {
          const template = lookup(qualifiedName(term));
          if (!template) return;
          const args = complete(scopes.defs.get(template.id), term.args.map(key));
          return args && qualify(compound(template.id, args), term.cv);
        }
        case 'pointer':
          return qualify(compound('*', [key(term.pointee)]), term.cv);
        case 'lvalue-ref':
        case 'rvalue-ref': {
          // [dcl.ref] Only an rvalue reference to an rvalue reference stays one.
          const target = key(term.target);
          if (!target || target.reference === 'lvalue-ref') return target;
          return { ...target, reference: term.kind };
        }
        case 'array': {
          const element = key(term.element);
          if (!term.bound) return compound('[]', [element]);
          const bound = lookup(term.bound);
          if (!bound) return;
          const extent = canonicalArrayExtent(bound.id);
          return compound('[]', [element, { id: extent, cv: 'none' }]);
        }
      }
    }
    return parsed.map(key);
  }

  // Expand defaults at every template-id, including nested ones. A default
  // may refer to an earlier parameter, or lead back to itself in broken code.
  function fillDefaults(owner: SymbolDefinition, args: (Argument | undefined)[]): boolean {
    const params = owner.typeParameters;
    if (!params || args.length >= params.length) return true;
    expanding ??= new Set();
    if (expanding.has(owner.nodeId) || --remaining < 0) return false;
    expanding.add(owner.nodeId);
    for (let i = args.length; i < params.length; i++) {
      const fallback = params[i].defaultType;
      args.push(fallback ? substitute('<' + fallback + '>', owner, args)?.[0] : undefined);
    }
    expanding.delete(owner.nodeId);
    return true;
  }

  function complete(
    owner: SymbolDefinition | undefined,
    args: (Argument | undefined)[],
  ): ArgumentList | undefined {
    if (!owner) return args;
    if (!fillDefaults(owner, args)) return;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!arg || !/^(?:[+-]?\d|true$|false$)/.test(arg.id)) continue;
      const id = integerId(arg.id, deduced(owner, i));
      if (id !== arg.id) args[i] = { ...arg, id };
    }
    return args;
  }

  return (
    owner: SymbolDefinition,
    list: string | undefined,
    origin?: Origin,
    actual?: ArgumentList,
  ): ArgumentList | undefined => {
    if (!list) return;
    const args = substitute(list, origin, actual);
    return args && complete(owner, args);
  };
}

export function sameTemplateArguments(wanted: ArgumentList, actual?: ArgumentList) {
  return (
    actual?.length === wanted.length &&
    wanted.every((arg, i) => {
      const other = actual[i];
      if (!arg || !other) return false;
      return arg.id === other.id && arg.cv === other.cv && arg.reference === other.reference;
    })
  );
}
