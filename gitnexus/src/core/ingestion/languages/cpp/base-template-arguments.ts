import type { ReferenceSite, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findReceiverTypeBinding } from '../../scope-resolution/scope/walkers.js';
import {
  parameterDelimiters,
  syntaxOffsets,
  withoutTypeComments,
} from '../../utils/type-parameters.js';
import type { CppDeduction } from './constraint-filter.js';
import { combineCppCv, type CppImplicitObject } from './implicit-object.js';
import {
  boundIntegerId,
  canonicalArrayExtent,
  splitIntegerArgument,
  valueParameterKind,
  type CppParameterKind,
} from './integer-literal.js';
import { CPP_FUNDAMENTAL_POINTEE } from './interpret.js';
import type { CppTemplateFacts } from './template-parameters.js';
import {
  canUnifyTermSequence,
  canonicalCppTypeTerm,
  matchCppSpecializationTerms,
  parseCppTypeTerm,
  specializationPatterns,
  type CppTypeTerm,
  type CvFlag,
} from './template-specialization.js';

// An argument comes from the object declaration, a base specifier, or the
// qualifier at the call site (no origin). Each has a different lookup scope.
export type Origin = TypeRef | SymbolDefinition | undefined;

function nestedOrigins(origin: Origin) {
  return origin && 'rawName' in origin ? origin.typeArgs : undefined;
}

/** Looks up a member of a template instance. A class nested in an instance has
 * no arguments of its own, so `enclosing` holds that instance instead. */
export interface MemberRole {
  readonly target: SymbolDefinition;
  readonly applied?: BoundTemplate;
  readonly enclosing?: BoundTemplate;
}
export type ArgumentRole = 'receiver' | 'template' | MemberRole;

/** The templates that one pass can apply. Its identity also owns the parsed syntax. */
export interface TemplateDefinitions {
  readonly defs: { get(id: string): SymbolDefinition | undefined };
}

// A compound alias must be expanded where it was declared, in the same
// interning table as the written template arguments.
export type ResolveArgument = (
  name: string,
  origin: Origin,
  role?: ArgumentRole,
) => string | SymbolDefinition | undefined;
interface Argument {
  readonly id: string;
  readonly cv: CppImplicitObject['cv'];
  readonly reference?: 'lvalue-ref' | 'rvalue-ref';
  readonly isValue?: true;
}
export type ArgumentList = readonly (Argument | undefined)[];
export type ArgumentShapes = Map<string, { name: string; args: ArgumentList; member?: string }>;
type Term = CppTypeTerm | { readonly kind: 'constant'; readonly text: string };
/** Starts the identity of a constant whose value is not known. No name of a type does. */
export const CPP_UNKNOWN_VALUE = '?=';
const isUnknownValue = (id: string) => id.startsWith(CPP_UNKNOWN_VALUE);
/** Ends the identity of a number converted to a type that is not known. */
export const CPP_UNKNOWN_KIND = '\0?';
const VALUE_ARGUMENT = /^(?:[+-]?\d|(?:u8|[LUu])?'|(?:true|false|nullptr)$|sizeof\(|\?=)/;
// One lookup can alternate between defaults and aliases in incomplete code.
const MAX_DECLARATION_EXPANSIONS = 128;

function constantTerm(text: string): Term | undefined {
  if (!splitIntegerArgument(text)) {
    const code = new Set(syntaxOffsets(text));
    for (const { 0: name, index } of text.matchAll(/[A-Za-z_]\w*/g)) {
      // The prefix of a literal such as R"(text)" or L'x' is not a name.
      if (/["']/.test(text.charAt(index + name.length))) continue;
      if (code.has(index) && name !== 'sizeof' && !CPP_FUNDAMENTAL_POINTEE.test(name)) return;
    }
  }
  return { kind: 'constant', text };
}

// A character literal can itself contain a comma. Keep opaque constant
// expressions such as sizeof("a :: b") intact, but never compare an
// unsupported expression containing a potentially scope-dependent name.
function parseList(list: string): readonly Term[] | null {
  list = withoutTypeComments(list);
  if (/^<\s*>$/.test(list)) return [];
  const terms: Term[] = [];
  let start = 1;
  for (const end of parameterDelimiters(list, start)) {
    const text = list.slice(start, end).trim();
    if (!text) return null;
    const term = parseCppTypeTerm(text, 'source') ?? constantTerm(text);
    if (!term) return null;
    terms.push(term);
    if (list[end] === '>') return end === list.length - 1 ? terms : null;
    start = end + 1;
  }
  return null;
}

// Only parsed syntax is reusable. Rebind names at the caller or declaration
// on every comparison, even when two files use the same spelling.
const syntaxByPass = new WeakMap<TemplateDefinitions, Map<string, readonly Term[] | null>>();

function parseArguments(list: string, scopes: TemplateDefinitions) {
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

// The class-scope pass already reads these facts. Keep only the exceptional
// declarations whose argument positions differ from the list of bindings.
const positionalClasses = new WeakMap<TemplateDefinitions, Map<string, CppTemplateFacts>>();

export function registerPositionalClass(
  scopes: ScopeResolutionIndexes,
  owner: SymbolDefinition,
  facts: CppTemplateFacts,
) {
  let classes = positionalClasses.get(scopes);
  if (!classes) {
    classes = new Map();
    positionalClasses.set(scopes, classes);
  }
  classes.set(owner.nodeId, facts);
}

function validAliasArguments(owner: SymbolDefinition, args: ArgumentList, info?: CppTemplateFacts) {
  if ((info?.parameterSlots ?? owner.typeParameters)?.length !== args.length) return false;
  return args.every((arg, index) => {
    const kind = info?.parameterKinds?.[index];
    if (!arg || !kind) return false;
    return !!arg.isValue === (kind !== 'type');
  });
}

/** How the value of an enumerator names its enum. */
function enumIdentity({ filePath, declarationRange: at }: SymbolDefinition) {
  return `enum:${filePath}:${at?.startLine}:${at?.startCol}`;
}

/** An enumerator converts only to a parameter of its own enum. A constant such
 * as "constexpr E choice = E::a" has no known enum or value, so it is kept. */
function enumArgument(arg: Argument, target: SymbolDefinition) {
  if (isUnknownValue(arg.id) && !arg.id.includes('\0enum:')) return arg;
  return arg.id.endsWith('\0' + enumIdentity(target)) ? arg : undefined;
}

/** Compare only explicit template qualifiers. Intern compound arguments for
 * this one lookup so e.g. D<T> : B<Pair<T, T>> cannot double the size of the
 * substituted type at every hop. No state is shared between instantiations. */
export function templateArgumentKeys(
  scopes: TemplateDefinitions,
  resolve: ResolveArgument,
  facts: (owner: SymbolDefinition) => CppTemplateFacts | undefined,
  shapes?: ArgumentShapes,
) {
  let compounds: Map<string, string> | undefined;
  let expanding: Set<string> | undefined;
  let aliases: Map<string, Argument | undefined> | undefined;
  let remaining = MAX_DECLARATION_EXPANSIONS;
  const positional = positionalClasses.get(scopes);

  function compound(name: string, args: ArgumentList, member?: string): Argument | undefined {
    if (args.includes(undefined)) return;
    compounds ??= new Map();
    const key = JSON.stringify([name, args, member]);
    let id = compounds.get(key);
    if (!id) {
      id = '#' + compounds.size;
      compounds.set(key, id);
      shapes?.set(id, { name, args, member });
    }
    return { id, cv: 'none' };
  }

  // [basic.type.qualifier] An array and its elements have the same cv.
  // Keep it at the top level so "const T" with T=int[4] and "const int[4]"
  // build the same key, including for multidimensional arrays.
  function array(element: Argument | undefined, bound?: Argument): Argument | undefined {
    if (!element || element.reference) return;
    const parts: Argument[] = [{ id: element.id, cv: 'none' }];
    if (bound) parts.push({ id: canonicalArrayExtent(bound.id), cv: 'none' });
    const type = compound('[]', parts);
    return type && { id: type.id, cv: element.cv };
  }

  function aliasArgument(def: SymbolDefinition, actual?: ArgumentList): Argument | undefined {
    if (!def.declaredType) return;
    // Memoize applications separately. The same declaration may be
    // instantiated more than once in a single qualified base path.
    const id = actual ? compound(def.nodeId, actual)?.id : def.nodeId;
    if (!id) return;
    if (aliases?.has(id)) return aliases.get(id);
    if (--remaining < 0) return;
    aliases ??= new Map();
    // Keep cycles unresolved and bound recursion through nested declarations.
    aliases.set(id, undefined);
    const args = substitute('<' + def.declaredType + '>', def, actual);
    const result = args?.length === 1 ? args[0] : undefined;
    aliases.set(id, result);
    return result;
  }

  function substitute(
    list: string | readonly CppTypeTerm[],
    origin?: Origin,
    actual?: ArgumentList,
    argumentOrigins?: TypeRef['typeArgs'],
    resolveName = resolve,
  ): (Argument | undefined)[] | undefined {
    const parsed = typeof list === 'string' ? parseArguments(list, scopes) : list;
    if (!parsed) return;
    const owner = origin && 'nodeId' in origin ? origin : undefined;
    const info = owner && (owner.type === 'Typedef' ? facts(owner) : positional?.get(owner.nodeId));
    const params = info?.parameterSlots ?? owner?.typeParameters;
    function lookup(name: string, at: Origin): Argument | undefined {
      if (CPP_FUNDAMENTAL_POINTEE.test(name)) return { id: name, cv: 'none' };
      if (VALUE_ARGUMENT.test(name)) return { id: name, cv: 'none', isValue: true };
      const position = params?.findIndex((param) => param.name === name) ?? -1;
      if (position >= 0) return actual?.[position];
      const resolved = resolveName(name, at);
      if (!resolved) return;
      if (typeof resolved !== 'string') return aliasArgument(resolved);
      // The name of a constant stands for its value.
      const isValue = VALUE_ARGUMENT.test(resolved);
      return { id: resolved, cv: 'none', ...(isValue && { isValue }) };
    }
    // Outer<int>::X and Outer<long>::X share the declaration of X. Bind
    // the enclosing arguments at their origin before comparing the members.
    function nestedType(term: Extract<CppTypeTerm, { kind: 'named' }>, at: Origin) {
      if (!term.qualifier.includes('<')) return lookup(qualifiedName(term), at);
      if (!shapes || --remaining < 0) return;
      const qualifier = parseCppTypeTerm(term.qualifier, 'source');
      if (qualifier?.kind !== 'app' && qualifier?.kind !== 'named') return;
      const instance = key(qualifier, at);
      if (!instance || expanding?.has(instance.id)) return;
      const shape = shapes.get(instance.id);
      if (!shape) return;
      const owner = scopes.defs.get(shape.name);
      if (!owner) return;
      const bound = { wanted: shape.args, argumentsOf, shapes };
      // The shape of a member such as Outer<int>::Inner holds its enclosing
      // instance. The member itself has no arguments to select by.
      const inside = shape.member !== undefined;
      if (!inside && !validAliasArguments(owner, shape.args, facts(owner))) return;
      const role = inside ? { target: owner, enclosing: bound } : { target: owner, applied: bound };
      // An enclosing specialization can refer back to this same type.
      expanding ??= new Set();
      expanding.add(instance.id);
      const member = resolveName(term.name, at, role);
      expanding.delete(instance.id);
      if (typeof member === 'string') return compound(member, [instance], term.name);
      if (member) return aliasArgument(member);
    }
    // A factory result can mix names from different scopes at any depth.
    // Bind the template where it was written and each argument at its origin.
    function keys(terms: readonly Term[], at: Origin, refs?: TypeRef['typeArgs']) {
      return terms.map((term, i) => key(term, refs?.[i] ?? at));
    }
    function key(term: Term, at: Origin): Argument | undefined {
      switch (term.kind) {
        case 'constant':
          return { id: term.text, cv: 'none', isValue: true };
        case 'named':
          return qualify(nestedType(term, at), term.cv);
        case 'app': {
          const template = resolveName(qualifiedName(term), at, 'template');
          if (!template) return;
          const owner = typeof template === 'string' ? scopes.defs.get(template) : template;
          const args = complete(owner, keys(term.args, at, nestedOrigins(at)));
          if (!args) return;
          const type =
            typeof template === 'string' ? compound(template, args) : aliasArgument(template, args);
          return qualify(type, term.cv);
        }
        case 'pointer':
          return qualify(compound('*', [key(term.pointee, at)]), term.cv);
        case 'lvalue-ref':
        case 'rvalue-ref': {
          // [dcl.ref] Only an rvalue reference to an rvalue reference stays one.
          const target = key(term.target, at);
          if (!target || target.reference === 'lvalue-ref') return target;
          return { ...target, reference: term.kind };
        }
        case 'array': {
          const element = key(term.element, at);
          if (!term.bound) return array(element);
          const bound = lookup(term.bound, at);
          return bound && array(element, bound);
        }
      }
    }
    return keys(parsed, origin, argumentOrigins);
  }

  // [temp.arg.nontype] A later default sees the converted parameter.
  // For <unsigned N, auto M = N>, M deduces unsigned even for A<1>.
  function bindValue(
    owner: SymbolDefinition,
    kind: CppParameterKind | undefined,
    arg: Argument | undefined,
    args: ArgumentList,
  ) {
    // A null pointer constant retains its identity for pointer,
    // member-pointer and decltype(nullptr) parameters.
    if (!arg?.isValue || arg.id === 'nullptr') return arg;
    if (kind === 'auto' && arg.id.endsWith(CPP_UNKNOWN_KIND)) return;
    if (typeof kind === 'object') return bindNamedKind(owner, kind.typeName, arg, args);
    return convertValue(arg, kind);
  }

  function convertValue(arg: Argument, kind: (CppParameterKind & string) | undefined) {
    const id = boundIntegerId(arg.id, kind);
    return id === arg.id ? arg : { ...arg, id };
  }

  /** The parameter type is a name, such as a typedef or an earlier parameter. */
  function bindNamedKind(
    owner: SymbolDefinition,
    typeName: string,
    arg: Argument,
    args: ArgumentList,
  ) {
    // The name is bound where the template was declared. A missing type cannot
    // justify an int conversion.
    const type = substitute('<' + typeName + '>', owner, args)?.[0];
    const target = type && scopes.defs.get(type.id);
    if (target?.type === 'Enum') return enumArgument(arg, target);
    if (isUnknownValue(arg.id)) return arg;
    // [temp.arg.nontype] An integer keeps its value in a type from outside the
    // index, such as std::size_t. Only a deduced parameter needs that type.
    // A constant of such a type keeps a value that fits in every integer type.
    const [number, constant] = arg.id.split(CPP_UNKNOWN_KIND);
    const isKept = /^\d+$/.test(number) && (constant === undefined || Number(number) <= 127);
    if (!type && isKept) return { ...arg, id: number + CPP_UNKNOWN_KIND };
    if (!type || !CPP_FUNDAMENTAL_POINTEE.test(type.id)) return;
    const kind = valueParameterKind(type.id);
    return typeof kind === 'object' ? undefined : convertValue(arg, kind);
  }

  // Expand defaults at every template-id, including nested ones. A default
  // may refer to an earlier parameter, or lead back to itself in broken code.
  function fillDefaults(
    owner: SymbolDefinition,
    args: (Argument | undefined)[],
    info?: CppTemplateFacts,
  ): boolean {
    const params: CppTemplateFacts['parameterSlots'] = info?.parameterSlots ?? owner.typeParameters;
    if (!params || args.length >= params.length) return true;
    expanding ??= new Set();
    if (expanding.has(owner.nodeId) || --remaining < 0) return false;
    expanding.add(owner.nodeId);
    for (let i = args.length; i < params.length; i++) {
      const { defaultType: fallback, defaultPosition: at } = params[i];
      const origin = at
        ? { ...owner, nameRange: { ...at, endLine: at.startLine, endCol: at.startCol } }
        : owner;
      const arg = fallback ? substitute('<' + fallback + '>', origin, args)?.[0] : undefined;
      args.push(bindValue(owner, info?.parameterKinds?.[i], arg, args));
    }
    expanding.delete(owner.nodeId);
    return true;
  }

  function complete(
    owner: SymbolDefinition | undefined,
    args: (Argument | undefined)[],
  ): ArgumentList | undefined {
    if (!owner) return args;
    const special = positional?.get(owner.nodeId);
    const checkPositions = owner.type === 'Typedef' || special;
    // Fully supplied class type arguments require neither conversion nor defaults.
    if (
      !checkPositions &&
      args.length >= (owner.typeParameters?.length ?? 0) &&
      !args.some((arg) => arg?.isValue)
    )
      return args;
    const info = special ?? facts(owner);
    for (let i = 0; i < args.length; i++)
      args[i] = bindValue(owner, info?.parameterKinds?.[i], args[i], args);
    if (!fillDefaults(owner, args, info)) return;
    if (checkPositions && !validAliasArguments(owner, args, info)) return;
    return args;
  }

  function argumentsOf(
    owner: SymbolDefinition | undefined,
    list: string | readonly CppTypeTerm[] | undefined,
    origin?: Origin,
    actual?: ArgumentList,
    resolveName?: ResolveArgument,
  ): ArgumentList | undefined {
    if (!list) return;
    // With no owner the list can wrap the receiver itself, <Alias<T>>.
    // Alias belongs to the root reference and only T uses typeArgs[0].
    const args = substitute(list, origin, actual, owner && nestedOrigins(origin), resolveName);
    return args && complete(owner, args);
  }
  return argumentsOf;
}

// The qualifier and each inherited argument list must use the same
// interning table. Compound IDs have meaning only within one lookup.
export interface BoundTemplate {
  readonly wanted: ArgumentList;
  readonly argumentsOf: ReturnType<typeof templateArgumentKeys>;
  readonly shapes: ArgumentShapes;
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

export type CppArgumentSite = Pick<ReferenceSite, 'inScope' | 'atRange' | 'argumentDetails'>;

/** The type of a named argument was written where the variable is declared. */
export function bindDeducedType(
  argumentsOf: BoundTemplate['argumentsOf'],
  site: CppArgumentSite,
  scopes: ScopeResolutionIndexes,
  { type, index, declaredBy }: CppDeduction,
) {
  if (declaredBy) return argumentsOf(undefined, '<' + type + '>', declaredBy);
  const source = site.argumentDetails?.[index]?.lookup;
  const origin =
    source &&
    findReceiverTypeBinding(site.inScope, source.name, scopes, { position: site.atRange });
  if (source && !origin) return;
  return argumentsOf(undefined, '<' + type + '>', origin);
}

// Each spelling must resolve to one type in the same interning table.
// In particular, two failed lookups cannot establish equality.
export function sameDeducedType(
  argumentsOf: BoundTemplate['argumentsOf'],
  site: CppArgumentSite,
  scopes: ScopeResolutionIndexes,
  left: CppDeduction,
  right: CppDeduction,
) {
  const bind = (deduced: CppDeduction) => bindDeducedType(argumentsOf, site, scopes, deduced);
  if (!left.declaredBy && left.type === right.type && !site.argumentDetails) return left;
  const wanted = bind(left);
  if (wanted?.length !== 1 || !wanted[0]) return;
  const actual = bind(right);
  if (actual?.length !== 1 || !actual[0]) return;
  if (!sameTemplateArguments(wanted, actual)) return null;
  // A fixed slot only checks equality. It produces no new spelling to resolve at the call.
  if (left.declaredBy) return right;
  // A local alias may have hidden either spelling since the declaration.
  for (const candidate of [left, right]) {
    if (sameTemplateArguments(wanted, argumentsOf(undefined, '<' + candidate.type + '>')))
      return candidate;
  }
}

function cvFlags(spelling: string): ReadonlySet<CvFlag> {
  const flags: CvFlag[] = ['const', 'volatile'];
  return new Set(flags.filter((flag) => spelling.includes(flag)));
}

// Specializations compare interned identities. A base alias can instead
// request spellings to rebind in the derived class. Bound the walk even
// for an alias that repeatedly doubles its argument (Pair<T, T>).
export function argumentTerms(
  args: ArgumentList,
  shapes: ArgumentShapes,
  nameOf?: (id: string) => string,
) {
  let remaining = MAX_DECLARATION_EXPANSIONS;
  function term(arg: Argument): CppTypeTerm | undefined {
    if (--remaining < 0) return;
    if (arg.reference) {
      const target = term({ id: arg.id, cv: arg.cv });
      return target && { kind: arg.reference, target };
    }
    const shape = shapes.get(arg.id);
    const cv = cvFlags(arg.cv);
    if (!shape) return { kind: 'named', name: nameOf?.(arg.id) ?? arg.id, qualifier: '', cv };
    const first = shape.args[0];
    if (first && shape.member) return memberTerm(arg.id, first, shape.member, cv);
    if (first && shape.name === '[]') {
      const element = term({ id: first.id, cv: arg.cv });
      return element && { kind: 'array', element, bound: shape.args[1]?.id ?? null };
    }
    if (first && shape.name === '*') {
      const pointee = term(first);
      return pointee && { kind: 'pointer', pointee, cv };
    }
    const nested = list(shape.args);
    return (
      nested && {
        kind: 'app',
        name: nameOf?.(shape.name) ?? shape.name,
        qualifier: '',
        args: nested,
        cv,
      }
    );
  }
  // A nested class is one type for deduction. Only expand the owner when
  // a caller requests a spelling, e.g. Outer<int>::X, never X<Outer<int>>.
  function memberTerm(
    id: string,
    enclosing: Argument,
    name: string,
    cv: ReadonlySet<CvFlag>,
  ): CppTypeTerm | undefined {
    if (!nameOf) return { kind: 'named', name: id, qualifier: '', cv };
    const owner = term(enclosing);
    return owner && { kind: 'named', name, qualifier: canonicalCppTypeTerm(owner), cv };
  }
  function list(items: ArgumentList): CppTypeTerm[] | undefined {
    const terms: CppTypeTerm[] = [];
    for (const item of items) {
      const value = item && term(item);
      if (!value) return;
      terms.push(value);
    }
    return terms;
  }
  return list(args);
}

function specializationTerms(
  def: SymbolDefinition,
  paramNames: ReadonlySet<string> | undefined,
  primary: SymbolDefinition | undefined,
  argumentsOf: BoundTemplate['argumentsOf'],
  shapes: ArgumentShapes,
  facts: (owner: SymbolDefinition) => CppTemplateFacts | undefined,
) {
  const args = def.templateArguments;
  const info = facts(def);
  // A pattern variable keeps its kind when an alias substitutes it.
  const params = def.typeParameters?.map(({ name }, i): Argument => {
    const kind = info?.parameterKinds?.[i];
    return { id: name, cv: 'none', isValue: kind && kind !== 'type' ? true : undefined };
  });
  const list = info?.specializationArguments ?? (args && specializationPatterns(args, paramNames));
  const bound = argumentsOf(primary, list, def, params);
  return bound && argumentTerms(bound, shapes);
}

// Base<Token*> identifies the subobject. A method declared by Base<U*>
// instead sees U = Token. Deduce the whole pattern before reading any slot.
export function baseParameterBindings(
  target: SymbolDefinition,
  actual: ArgumentList | undefined,
  argumentsOf: BoundTemplate['argumentsOf'],
  shapes: ArgumentShapes | undefined,
  facts: (owner: SymbolDefinition) => CppTemplateFacts | undefined,
  primary?: SymbolDefinition,
) {
  if (!target.templateArguments || !target.typeParameters?.length) return actual;
  if (!actual || !shapes) return;
  const names = new Set(target.typeParameters.map((p) => p.name));
  const patterns = specializationTerms(target, names, primary, argumentsOf, shapes, facts);
  const args = argumentTerms(actual, shapes);
  const bindings = new Map<string, CppTypeTerm>();
  if (!patterns || !args || !canUnifyTermSequence(patterns, args, names, false, bindings)) return;
  const terms: CppTypeTerm[] = [];
  for (const { name } of target.typeParameters) {
    const term = bindings.get(name);
    if (!term) return;
    terms.push(term);
  }
  // These leaves already carry definition IDs. Intern the compounds in
  // the same table without looking up those IDs as source spellings.
  return argumentsOf(undefined, terms, undefined, undefined, (id) => id);
}

/** Specializations with an argument that has no definition here, such as
 * Codec<std::string>. They cannot match an argument that has one. */
export function unreadSpecializations(
  primary: SymbolDefinition,
  candidates: readonly SymbolDefinition[],
  { argumentsOf, shapes }: BoundTemplate,
  facts: (owner: SymbolDefinition) => CppTemplateFacts | undefined,
) {
  return candidates.filter((def) => {
    const names = def.typeParameters?.length
      ? new Set(def.typeParameters.map(({ name }) => name))
      : undefined;
    return !specializationTerms(def, names, primary, argumentsOf, shapes, facts);
  });
}

/** A size that is not known can equal every number except zero, and every other size. */
function mayEqualSize(left: CppTypeTerm, right: CppTypeTerm): boolean {
  if (left.kind !== 'named' || right.kind !== 'named' || left.name === right.name) return false;
  const names = [left.name, right.name];
  return (
    names.some((name) => name.startsWith('sizeof(')) &&
    names.every((name) => /^(?:sizeof\(|[1-9])/.test(name))
  );
}

export function specializedBase(
  primary: SymbolDefinition,
  candidates: readonly SymbolDefinition[],
  { wanted, argumentsOf, shapes }: BoundTemplate,
  facts: (owner: SymbolDefinition) => CppTemplateFacts | undefined,
) {
  const terms = argumentTerms(wanted, shapes);
  if (!terms) return;
  let incomplete = false;
  let openSize = false;
  const match = matchCppSpecializationTerms(candidates, terms, (def, paramNames) => {
    const patterns = specializationTerms(def, paramNames, primary, argumentsOf, shapes, facts);
    if (!patterns) incomplete = true;
    openSize ||= !!patterns?.some((term, i) => mayEqualSize(term, terms[i]));
    return patterns;
  });
  // The matcher returns an exact specialization before visiting partials.
  // Only an unparsed pattern in a tier we actually searched can block it.
  if (incomplete || match === 'ambiguous') return;
  // Another specialization with that value would be a better match than these.
  if (openSize && (!match[0] || match[0].typeParameters?.length)) return;
  return match[0] ?? primary;
}
