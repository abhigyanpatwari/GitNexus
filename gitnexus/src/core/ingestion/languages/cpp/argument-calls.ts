/** Types of call arguments that are themselves calls, as in `g(make())`.
 *
 * Capture cannot type them, because a callee is usually declared in a header.
 * It records which call supplies each argument, and the complete spelling of a
 * return type. Once imports are linked, the argument gets the type of a
 * variable declared with that return type, and the value category of the call. */
import type {
  ParameterTypeClass,
  ParsedFile,
  Range,
  ReferenceSite,
  ScopeId,
  SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { narrowOverloadCandidates } from '../../scope-resolution/passes/overload-narrowing.js';
import {
  findReceiverTypeBinding,
  isClassLike,
  resolveClassBindingForName,
} from '../../scope-resolution/scope/walkers.js';
import type { WorkspaceResolutionIndex } from '../../scope-resolution/workspace-index-types.js';
import { nodeToCapture, sourceRangeKey, type SyntaxNode } from '../../utils/ast-helpers.js';
import { pickCppAdlCandidates, setCppAdlResultClasses } from './adl.js';
import {
  classifyCppParameterType,
  cppCallArguments,
  normalizeCppTypeText,
} from './arity-metadata.js';
import {
  collapseCppRedeclarations,
  findCallableBindingsAndAdlBlocker,
} from './callable-bindings.js';
import type { CppCaptureSideChannel } from './capture-side-channel.js';
import type { CppConstraintPayload } from './constraint-extractor.js';
import { cppReceiverUsesArrow } from './implicit-object.js';
import { enclosingNamespaces } from './inline-namespaces.js';
import { cppHasMemberUsing, cppMayDeriveFrom, sameCppConversionClass } from './member-lookup.js';
import { CPP_NARROWING_HOOKS } from './overload-hooks.js';
import { cppQualifiedNamespaceOverloads } from './qualified-namespace-call.js';
import { isArithmeticType } from './standard-conversions.js';
import { cppAccessCaller, cppAliasNamed, cppNamespaceAliasCall } from './type-aliases.js';

export interface CppArgumentType {
  readonly type: string;
  readonly shape: ParameterTypeClass;
}

export interface CppMovedArgument extends CppArgumentType {
  /** The type as the variable is declared, with its qualifiers. */
  readonly written: string;
}

export interface CppArgumentCalls {
  /** For the range of a call, the range of the call supplying each argument. */
  readonly calls: Record<string, readonly (string | null)[]>;
  /** For the range of `std::move(x)`, the type of that variable. */
  readonly moves: Record<string, CppMovedArgument>;
  /** For the range of a function's name, a return type with cv, `*` or `&`. */
  readonly returns: Record<string, string>;
}

const factsByFile = new Map<string, CppArgumentCalls>();

export function resetCppArgumentCalls(file: string): void {
  factsByFile.delete(file);
}

/** The resolver reads the snapshot of these facts, so none stay here. */
export function takeCppArgumentCalls(file: string): CppArgumentCalls | undefined {
  const facts = factsByFile.get(file);
  factsByFile.delete(file);
  return facts;
}

function factsOf(file: string): CppArgumentCalls {
  let facts = factsByFile.get(file);
  if (!facts) {
    facts = { calls: {}, moves: {}, returns: {} };
    factsByFile.set(file, facts);
  }
  return facts;
}

const nodeKey = (node: SyntaxNode) => sourceRangeKey(nodeToCapture('', node).range);

export function recordCppArgumentCalls(
  call: SyntaxNode,
  file: string,
  movedArgument: (arg: SyntaxNode) => CppMovedArgument | undefined,
): void {
  const args = cppCallArguments(call);
  if (!args?.some((arg) => arg.type === 'call_expression')) return;
  const { calls, moves } = factsOf(file);
  calls[nodeKey(call)] = args.map((arg) => (arg.type === 'call_expression' ? nodeKey(arg) : null));
  for (const arg of args) {
    const moved = movedArgument(arg);
    if (moved) moves[nodeKey(arg)] = moved;
  }
}

const cvOf = (node: SyntaxNode) =>
  node.children.filter(
    ({ text, type }) => type === 'type_qualifier' && /^(?:const|volatile)$/.test(text),
  );

/** Every other reader takes the type node `S` as the return type of
 * `const S* f()`. Keep the complete spelling apart for argument types. */
export function recordCppReturnType(
  fn: SyntaxNode,
  name: SyntaxNode | undefined,
  at: Range | undefined,
  file: string,
): void {
  const type = fn.childForFieldName('type');
  let node = name?.parent;
  while (node && node.type !== 'function_declarator') node = node.parent;
  if (!type || !at || !node) return;
  let declarator = '';
  for (node = node.parent; node && node.id !== fn.id; node = node.parent)
    declarator = [node.children[0], ...cvOf(node)].map(({ text }) => text).join(' ') + declarator;
  const cv = cvOf(fn).map(({ text }) => text + ' ');
  if (cv.length || declarator)
    factsOf(file).returns[sourceRangeKey(at)] = cv.join('') + type.text + declarator;
}

interface Result {
  readonly cv: string;
  readonly name: string;
  readonly args: string;
  /** Everything after the arguments, including a cv written there. */
  readonly declarator: string;
  /** The scope of the declaration that spells this type. */
  readonly scope: ScopeId;
  /** The class or enum of that name. A built-in or standard type has none. */
  readonly target?: SymbolDefinition;
}

type Named = Pick<Result, 'name' | 'target'>;

interface Context {
  readonly files: readonly ParsedFile[];
  readonly byPath: ReadonlyMap<string, ParsedFile>;
  readonly scopes: ScopeResolutionIndexes;
  readonly workspace: WorkspaceResolutionIndex;
  /** By file, the scope that declares each callable. */
  readonly declaredIn: Map<string, ReadonlyMap<string, ScopeId>>;
  readonly returned: Map<string, Result | undefined>;
  /** By scope and spelling. */
  readonly classes: Map<string, SymbolDefinition | undefined>;
}

function declaringScope(def: SymbolDefinition, context: Context): ScopeId | undefined {
  let owners = context.declaredIn.get(def.filePath);
  if (!owners) {
    const index = new Map<string, ScopeId>();
    for (const scope of context.byPath.get(def.filePath)?.scopes ?? []) {
      for (const { def: declared } of [...scope.bindings.values()].flat())
        if (declared.filePath === def.filePath) index.set(declared.nodeId, scope.id);
    }
    owners = index;
    context.declaredIn.set(def.filePath, owners);
  }
  return owners.get(def.nodeId);
}

const lastName = (name: string) =>
  name.slice(Math.max(...[':', '.'].map((c) => name.lastIndexOf(c))) + 1);

function classAt(scope: ScopeId, name: string, scopes: ScopeResolutionIndexes) {
  return resolveClassBindingForName(scope, name, scopes, undefined, {
    purpose: 'type',
    qualifiedTypeSpellings: true,
  });
}

/** A header can reopen a namespace without holding the class itself, and the
 * scope of a file also lists the types nested in its classes. Search each
 * enclosing class and namespace by name, from the innermost one. */
function findClass(scope: ScopeId, name: string, context: Context): SymbolDefinition | undefined {
  const { scopes } = context;
  const { caller } = cppAccessCaller(scope, scopes);
  for (let owner = caller; owner; owner = enclosingClass(owner, scopes)) {
    const itself = scopes.defs.get(owner);
    if (itself && lastName(itself.qualifiedName ?? '') === name) return itself;
    const nested = members(owner, name, context);
    if (nested) return nested.find((def) => isClassLike(def.type));
  }
  const path = enclosingNamespaces(scopes, scope, 'transparent');
  for (; path.length; path.pop()) {
    const found = classAt(scope, [...path, name].join('::'), scopes);
    if (found) return found;
  }
  const found = classAt(scope, name, scopes);
  if (found && !enclosingClass(found.nodeId, scopes)) return found;
  const qualifier = name.lastIndexOf('::');
  const owner = qualifier > 0 && findClass(scope, name.slice(0, qualifier), context);
  if (!owner) return;
  return members(owner.nodeId, lastName(name), context)?.find((def) => isClassLike(def.type));
}

/** A class also binds its own name inside its body. */
function enclosingClass(id: string, scopes: ScopeResolutionIndexes) {
  const owner = scopes.defs.get(id)?.ownerId;
  return owner === id ? undefined : owner;
}

/** The class with this name. No alias is followed: it may add a pointer or a cv
 * to its class, and overload ranking would take it for a different type. It
 * still hides a class with the same name in an outer scope. */
function classNamed(scope: ScopeId, name: string, context: Context) {
  const { classes, scopes } = context;
  const key = scope + '\0' + name;
  if (!classes.has(key))
    classes.set(
      key,
      cppAliasNamed(name, scope, scopes) ? undefined : findClass(scope, name, context),
    );
  return classes.get(key);
}

/** The standard library is not in the workspace. Its scalar aliases hide
 * which built-in type an overload would have to match. */
const isStandardClass = (name: string) =>
  name.startsWith('std::') && !/(?:_t|_type|::streamsize|::streamoff)$/.test(name);

/** `std::byte` and the other enums, which drop a cv like any scalar. */
const STANDARD_ENUM =
  /::(?:byte|\w*errc|memory_order|launch|\w+_status|openmode|fmtflags|iostate|seekdir|perms|\w+_options|chars_format|float_\w+_style)$/;

const isFixedType = (name: string) =>
  name === 'void' || isArithmeticType(name) || isStandardClass(name);

function splitArguments(name: string) {
  const open = name.indexOf('<');
  return open < 0
    ? { head: name, args: '' }
    : { head: name.slice(0, open), args: name.slice(open) };
}

const bareArguments = (args: string) =>
  args
    .replace(/^<(.*)>$/s, '$1')
    .replaceAll(/\s+/g, ' ')
    .replaceAll(/ ?([<>,*&]) ?/g, '$1');

const TYPE_NAME = /[A-Za-z_][\w:]*/g;

/** Template arguments with each class replaced by its declaration, or undefined
 * when one of them is not known. */
function resolvedArguments(
  { args, scope }: Pick<Result, 'args' | 'scope'>,
  context: Context,
): string | undefined {
  let known = true;
  const resolved = bareArguments(args).replaceAll(TYPE_NAME, (word) => {
    if (word === 'const' || isFixedType(word)) return word;
    const target = classNamed(scope, word, context);
    known &&= target !== undefined;
    return target?.nodeId ?? word;
  });
  return known ? resolved : undefined;
}

function splitWrittenType(written: string) {
  const text = written.trim();
  let type = text;
  while (/(?:\b(?:const|volatile)|[*&])$/.test(type))
    type = type.replace(/(?:const|volatile|[*&])$/, '').trimEnd();
  const cv = /^(?:(?:const|volatile)\s+)*/.exec(type)?.[0] ?? '';
  const { head, args } = splitArguments(
    type.slice(cv.length).replace(/^(?:struct|class|union|enum)\s+/, ''),
  );
  return { cv, name: head, args, declarator: text.slice(type.length) };
}

/** Class lookup knows the parameters of an enclosing class template, but not
 * those of the function itself. */
function isTemplateParameter(def: SymbolDefinition, name: string): boolean {
  const constraints = def.templateConstraints as CppConstraintPayload | undefined;
  return constraints?.templateParams.includes(name) ?? false;
}

function readReturnedType(def: SymbolDefinition, context: Context): Result | undefined {
  const facts = context.byPath.get(def.filePath)?.captureSideChannel as
    | CppCaptureSideChannel
    | undefined;
  const at = def.nameRange && sourceRangeKey(def.nameRange);
  const written = (at && facts?.argumentCalls?.returns[at]) ?? def.returnType;
  const scope = declaringScope(def, context);
  if (!written || !scope) return;
  const type = { ...splitWrittenType(written), scope };
  // `Box<int>::Node` is not a `Box<int>`.
  if (type.args && !type.args.endsWith('>')) return;
  if (resolvedArguments(type, context) === undefined) return;
  if (isFixedType(type.name)) return type;
  if (isTemplateParameter(def, type.name)) return;
  const target = classNamed(scope, type.name, context);
  return target && { ...type, target };
}

function returnedType(def: SymbolDefinition, context: Context) {
  if (!context.returned.has(def.nodeId))
    context.returned.set(def.nodeId, readReturnedType(def, context));
  return context.returned.get(def.nodeId);
}

/** Members hide the functions of every enclosing namespace, and the members
 * of a class hide those of its bases. */
function members(owner: string, name: string, { scopes, workspace }: Context) {
  for (const id of [owner, ...scopes.methodDispatch.mroFor(owner)]) {
    // `using Base::name` adds overloads that this class does not declare.
    if (cppHasMemberUsing(id, name)) return [];
    const found = workspace.classScopeByDefId.get(id)?.bindings.get(name);
    // The scope of a class lists a member template twice.
    if (found?.length) return [...new Map(found.map(({ def }) => [def.nodeId, def])).values()];
  }
}

function unqualifiedTargets(call: ReferenceSite, file: ParsedFile, context: Context) {
  const { scopes, files } = context;
  const position = call.atRange;
  const found = findCallableBindingsAndAdlBlocker(call.inScope, call.name, scopes, {
    position,
    callee: true,
  });
  if (found.nonCallableFound || found.blockScopeDeclFound) return found.callables;
  const { caller } = cppAccessCaller(call.inScope, scopes);
  const own = caller && members(caller, call.name, context);
  // The base of a template may depend on its parameters. It is not searched then.
  const inherited = own?.some(({ ownerId }) => ownerId !== caller);
  if (inherited && scopes.defs.get(caller)?.typeParameters?.length) return [];
  if (own) return own;
  const adl = pickCppAdlCandidates(call, file, scopes, files);
  if (!adl) return found.callables;
  return collapseCppRedeclarations([...new Set([...found.callables, ...adl])], scopes, {
    filePath: file.filePath,
    position,
  });
}

/** The class whose member a call names through an object or a qualifier. */
function memberOwner(
  call: ReferenceSite,
  receiver: string,
  { filePath }: ParsedFile,
  context: Context,
) {
  if (call.callForm !== 'member') return classNamed(call.inScope, receiver, context);
  const binding = findReceiverTypeBinding(call.inScope, receiver, context.scopes, {
    position: call.atRange,
  });
  // `operator->` calls a member of another class than the one of the object.
  if (cppReceiverUsesArrow(filePath, call) && !binding?.declaredSpelling?.endsWith('*')) return;
  return binding && classNamed(binding.declaredAtScope, binding.rawName, context);
}

/** The functions a call can select, using the lookup of the call itself.
 * There are none when the receiver is unknown. */
function targets(
  call: ReferenceSite,
  file: ParsedFile,
  context: Context,
): readonly SymbolDefinition[] {
  const { scopes, files } = context;
  const receiver = call.explicitReceiver?.name;
  if (call.callForm === 'constructor') {
    const built = classNamed(call.inScope, call.name, context);
    return (built && members(built.nodeId, lastName(call.name), context)) ?? [];
  }
  if (receiver === undefined) return unqualifiedTargets(call, file, context);
  if (call.callForm !== 'member') {
    const found = cppQualifiedNamespaceOverloads(
      receiver,
      call.name,
      files,
      scopes,
      call,
      call.inScope,
      cppNamespaceAliasCall,
    );
    if (found) return found === 'ambiguous' ? [] : found.overloads;
  }
  const owner = memberOwner(call, receiver, file, context);
  return (owner && members(owner.nodeId, call.name, context)) ?? [];
}

/** The remaining overloads once arity and the typed arguments are considered. */
function overloadsOf(call: ReferenceSite, file: ParsedFile, context: Context) {
  return narrowOverloadCandidates(targets(call, file, context), call.arity, call.argumentTypes, {
    ...CPP_NARROWING_HOOKS,
    argumentTypeClasses: call.argumentTypeClasses,
  });
}

/** `Money(5)` creates an object of the class, whichever constructor runs. */
function constructed(call: ReferenceSite, context: Context): Result | undefined {
  const receiver = call.explicitReceiver ? call.explicitReceiver.name + '::' : '';
  const target = classNamed(call.inScope, receiver + call.name, context);
  return (
    target && { cv: '', name: call.name, args: '', declarator: '', scope: call.inScope, target }
  );
}

const isClass = (def?: SymbolDefinition) => def?.type === 'Class' || def?.type === 'Struct';

/** Whether two types name the same class, whatever their template arguments. */
function sameName(a: Named, b: Named): boolean {
  return a.target || b.target ? a.target?.nodeId === b.target?.nodeId : a.name === b.name;
}

/** Overloads that agree on the result type it without being told apart. */
function resultOf(call: ReferenceSite, file: ParsedFile, context: Context): Result | undefined {
  const selected = overloadsOf(call, file, context);
  if (call.callForm !== 'member' && selected.every(({ type }) => type === 'Constructor'))
    return constructed(call, context);
  const [first, ...rest] = selected.map((def) => returnedType(def, context));
  if (!first) return;
  const agrees = (other?: Result) =>
    other?.cv === first.cv &&
    other.declarator === first.declarator &&
    sameName(first, other) &&
    resolvedArguments(first, context) === resolvedArguments(other, context);
  return rest.every((other) => agrees(other)) ? first : undefined;
}

function qualifiedName(def: SymbolDefinition): string {
  return [def.namespacePrefix, def.qualifiedName].filter(Boolean).join('.').replaceAll('.', '::');
}

interface Parameter {
  /** The name that overload ranking compares. */
  readonly base: string;
  /** Whether it is the class of the argument, whatever the template arguments. */
  readonly named: boolean;
  readonly same: boolean;
  /** Whether it is a base of the argument. */
  readonly derived: boolean;
}

const UNRELATED = { named: false, same: false, derived: false };

/** Ranking compares template arguments as text, where `S` can be two classes.
 * A template named inside its own body has no arguments to compare. */
function comparesAsText(parameter: string, argument: string): boolean | undefined {
  const [left, right] = [bareArguments(parameter), bareArguments(argument)];
  return left === right || (left && right ? false : undefined);
}

/** How a parameter relates to an argument, or null for a template parameter.
 * An alias, or a type outside the workspace, leaves the relation unknown. */
function parameterAt(def: SymbolDefinition, index: number, argument: Result, context: Context) {
  const shapes = def.parameterTypeClasses;
  const last = shapes?.at(-1);
  const shape = shapes?.[index] ?? (last?.base === '...' ? last : undefined);
  const scope = declaringScope(def, context);
  if (!shape || !scope) return;
  const { base, typeIdentity = base, templateArguments = [] } = shape;
  // A returned value is not a function, an array or a pointer to one of them.
  if (shape.pointeeKind) return { ...UNRELATED, base };
  if (base === '...' || isTemplateParameter(def, base)) return null;
  const { head: name } = splitArguments(typeIdentity);
  const type = { name, args: '<' + templateArguments.join() + '>', scope };
  const target = isFixedType(name) ? undefined : classNamed(scope, base, context);
  if (!target && !isFixedType(name)) return;
  const named = sameName({ name, target }, argument);
  const same = named && resolvedArguments(type, context) === resolvedArguments(argument, context);
  if (named && same !== comparesAsText(type.args, argument.args)) return;
  const ancestors = argument.target
    ? context.scopes.methodDispatch.mroFor(argument.target.nodeId)
    : [];
  return {
    base,
    named,
    same,
    derived: target !== undefined && ancestors.includes(target.nodeId),
  };
}

function parametersAt(
  overloads: readonly SymbolDefinition[],
  index: number,
  argument: Result,
  context: Context,
): readonly Parameter[] | undefined {
  const parameters: Parameter[] = [];
  for (const def of overloads) {
    const parameter = parameterAt(def, index, argument, context);
    if (parameter === undefined) return;
    if (parameter) parameters.push(parameter);
  }
  return parameters;
}

/** Overload ranking compares spellings, and two classes can share a short
 * name. Choose a spelling that every parameter relates to as its class does. */
function spellingFor(
  { target, name }: Result,
  parameters: readonly Parameter[],
): string | undefined {
  if (isArithmeticType(name)) return name;
  // The bases of a standard class are unknown, and an unscoped enum converts
  // to the integer type chosen by its compiler. They only match themselves.
  if (!isClass(target) && !parameters.some(({ same }) => same)) return;
  if (!target) return name;
  const spellings = parameters.filter(({ named }) => named).map(({ base }) => base);
  return [qualifiedName(target), ...spellings].find((spelling) =>
    parameters.every(({ base, named, derived }) =>
      spelling === base || sameCppConversionClass(spelling, base)
        ? named
        : !named && cppMayDeriveFrom(spelling, base) === derived,
    ),
  );
}

function argumentShape(result: Result, name: string): ParameterTypeClass {
  const { cv, args, target, declarator } = result;
  // [expr.type] Only a class or a union keeps the cv of a returned value.
  const isScalar = target
    ? target.type === 'Enum'
    : !isStandardClass(result.name) || STANDARD_ENUM.test(result.name);
  const keepsCv = declarator || !isScalar;
  return {
    ...classifyCppParameterType((keepsCv ? cv : '') + name + args + declarator),
    valueCategory: declarator.endsWith('&') && !declarator.endsWith('&&') ? 'lvalue' : 'rvalue',
  };
}

/** An unqualified call also looks in the namespaces of its argument's class and
 * of the classes given to it as template arguments. */
function associate(
  types: readonly (Result | undefined)[],
  call: ReferenceSite,
  file: ParsedFile,
  context: Context,
) {
  const classes = types.flatMap((type) => {
    if (!type) return [];
    const names = type.args.match(TYPE_NAME) ?? [];
    return [type.target, ...names.map((name) => classNamed(type.scope, name, context))];
  });
  const known = classes.filter((def) => def !== undefined);
  setCppAdlResultClasses(file.filePath, call, known, context.scopes);
}

/** `std::move(x)` is a `T&&` for a variable declared as `T`, `T&` or `T&&`. */
function movedResult({ written }: CppMovedArgument, scope: ScopeId, context: Context): Result {
  const type = splitWrittenType(written);
  const declarator = type.declarator.replaceAll('&', '') + '&&';
  return { ...type, declarator, scope, target: classNamed(scope, type.name, context) };
}

/** The type of an argument in the spelling that `overloads` are compared by. */
function comparableType(
  result: Result,
  overloads: readonly SymbolDefinition[],
  index: number,
  context: Context,
): CppArgumentType | undefined {
  const parameters = parametersAt(overloads, index, result, context);
  const name = parameters && spellingFor(result, parameters);
  if (!name) return;
  const type = result.target ? name : normalizeCppTypeText(name);
  return { type, shape: argumentShape(result, name) };
}

interface Argument {
  readonly call?: ReferenceSite;
  readonly moved?: CppMovedArgument;
}

/** The type of a moved variable by its spelling alone. A parameter can name the
 * same class through an alias, which overload ranking takes for another class. */
function movedType(
  moved: CppMovedArgument,
  overloads: readonly SymbolDefinition[],
  index: number,
  context: Context,
): CppArgumentType | undefined {
  const name = lastName(moved.shape.base);
  const isRenamed = overloads.some((def) => {
    const base = def.parameterTypeClasses?.[index]?.base;
    if (!base || base === moved.shape.base) return false;
    const scope = declaringScope(def, context);
    return scope && cppAliasNamed(base, scope, context.scopes)?.declaredType?.includes(name);
  });
  return isRenamed ? undefined : moved;
}

/** The lookup of a qualified call compares the names of the types only. Whether
 * it would still select the overloads that the complete types select. */
function namesSuffice(site: ReferenceSite, overloads: readonly SymbolDefinition[]): boolean {
  if (!site.explicitReceiver || site.callForm === 'member') return true;
  const select = (argumentTypeClasses: ReferenceSite['argumentTypeClasses']) =>
    narrowOverloadCandidates(overloads, site.arity, site.argumentTypes, {
      ...CPP_NARROWING_HOOKS,
      argumentTypeClasses,
    });
  const byName = select(undefined);
  const complete = select(site.argumentTypeClasses);
  return byName.length === complete.length && complete.every((def) => byName.includes(def));
}

/** A call that already has one possible target keeps it. */
function typeArguments(
  site: ReferenceSite,
  inputs: readonly Argument[],
  file: ParsedFile,
  context: Context,
): ReferenceSite {
  const { argumentTypes, argumentTypeClasses } = site;
  if (!argumentTypes || !argumentTypeClasses) return site;
  const results = inputs.map(({ call }) => call && resultOf(call, file, context));
  const moves = inputs.map(({ moved }) => moved && movedResult(moved, site.inScope, context));
  if (!site.explicitReceiver) associate([...results, ...moves], site, file, context);
  if (!inputs.some(({ moved }, i) => moved || results[i])) return site;
  const overloads = overloadsOf(site, file, context);
  if (overloads.length < 2) return site;
  const types = inputs.map(({ moved }, i) => {
    const result = moves[i] ?? results[i];
    const type = result && comparableType(result, overloads, i, context);
    return type ?? (moved && movedType(moved, overloads, i, context));
  });
  // Its other candidates cannot be compared: keep those of ordinary lookup.
  if (results.some((result, i) => result && !types[i])) associate(moves, site, file, context);
  const typed = {
    ...site,
    argumentTypes: argumentTypes.map((type, i) => types[i]?.type ?? type),
    argumentTypeClasses: argumentTypeClasses.map((shape, i) => types[i]?.shape ?? shape),
  };
  return namesSuffice(typed, overloads) ? typed : site;
}

const compareStart = (a: Range, b: Range) => a.startLine - b.startLine || a.startCol - b.startCol;

function typeFileArguments(
  file: ParsedFile,
  { calls, moves }: CppArgumentCalls,
  sites: readonly ReferenceSite[],
  context: Context,
) {
  const typed = [...sites];
  const indexes = new Map<string, number>();
  const outer: { index: number; at: Range; inputs: readonly (string | null)[] }[] = [];
  for (const [index, { kind, atRange: at, callForm }] of sites.entries()) {
    if (kind !== 'call') continue;
    const key = sourceRangeKey(at);
    if (callForm !== 'constructor' || !indexes.has(key)) indexes.set(key, index);
    if (calls[key]) outer.push({ index, at, inputs: calls[key] });
  }
  // An argument starts after the call that takes it. From the last call
  // backwards, each argument already has the types of its own arguments.
  outer.sort((a, b) => compareStart(b.at, a.at));
  for (const { index, inputs } of outer) {
    const sources = inputs.map((key) =>
      key ? { call: typed[indexes.get(key) ?? -1], moved: moves[key] } : {},
    );
    typed[index] = typeArguments(typed[index], sources, file, context);
  }
  return typed;
}

/** Return new site lists for the affected files, on top of `replaced`. */
export function resolveCppArgumentCalls(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  workspace: WorkspaceResolutionIndex,
  replaced: ReadonlyMap<string, readonly ReferenceSite[]>,
): ReadonlyMap<string, readonly ReferenceSite[]> {
  const result = new Map(replaced);
  const context: Context = {
    files,
    byPath: new Map(files.map((file) => [file.filePath, file])),
    scopes,
    workspace,
    declaredIn: new Map(),
    returned: new Map(),
    classes: new Map(),
  };
  for (const file of files) {
    const facts = file.captureSideChannel as CppCaptureSideChannel | undefined;
    if (!facts?.argumentCalls) continue;
    const sites = replaced.get(file.filePath) ?? file.referenceSites;
    result.set(file.filePath, typeFileArguments(file, facts.argumentCalls, sites, context));
  }
  return result;
}
