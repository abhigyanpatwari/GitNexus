import {
  buildPositionIndex,
  type ParsedFile,
  type Range,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { lookupBindingsAt, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { isPythonSubscriptWrite, pythonAttributeAccessKinds } from './attribute-references.js';
import { readLiteralAll } from './expand-wildcards.js';
import { pythonStringLiteral } from './string-literal.js';

type Value =
  | { kind: 'name'; name: string; range: Range; member?: string }
  | { kind: 'call'; range: Range }
  | { kind: 'next'; callee: Name; iterator: Value }
  | { kind: 'unknown' };

type Name = Extract<Value, { kind: 'name' }>;
const mutators = new Set(['setattr', 'delattr']);
/** Positional arity of the unbound form, e.g. `object.__setattr__(obj, name, value)`. */
const dunderMutators = new Map([
  ['__setattr__', 3],
  ['__delattr__', 2],
]);
const nextBuiltin = new Set(['next']);
/** Free calls that can bind a module-level name the index never sees assigned. */
const namespaceWriters = new Set(['globals', 'locals', 'vars', 'exec', 'eval', 'setattr']);

export interface CleanupWrites {
  writes: { method: string; receiver: Value; callee?: Name }[];
  assignments: { declarationRange: Range; value: Value }[];
}

const span = (node: SyntaxNode) => syntheticCapture('', node, '').range;
const special = new Set([
  '__bases__',
  '__class__',
  '__dict__',
  '__init__',
  '__new__',
  '__getattr__',
  '__getattribute__',
  '__setattr__',
]);

/** `nextNames` are the spellings that may denote the builtin `next`. */
function value(node: SyntaxNode | null, nextNames: ReadonlySet<string> = nextBuiltin): Value {
  if (node?.type === 'identifier') return { kind: 'name', name: node.text, range: span(node) };
  if (node?.type === 'attribute') {
    const object = node.childForFieldName('object');
    const member = node.childForFieldName('attribute');
    if (object?.type === 'identifier' && member)
      return { kind: 'name', name: object.text, range: span(object), member: member.text };
  }
  if (node?.type === 'call') return callValue(node, nextNames);
  return { kind: 'unknown' };
}

/** The iterator of a `next(...)` call, when it names a value or a call. */
function nextIterator(iterator: SyntaxNode | null): Value | undefined {
  if (iterator?.type === 'identifier') return value(iterator);
  if (iterator?.type === 'call') return { kind: 'call', range: span(iterator) };
  return undefined;
}

/** A call, or a `next(...)` call when its callee may denote the builtin. */
function callValue(node: SyntaxNode, nextNames: ReadonlySet<string>): Value {
  const callee = value(node.childForFieldName('function'));
  const args = node.childForFieldName('arguments');
  const mayBeNext =
    callee.kind === 'name' &&
    (callee.member ? nextBuiltin.has(callee.member) : nextNames.has(callee.name));
  const iterator =
    mayBeNext && args?.namedChildCount === 1 ? nextIterator(args.firstNamedChild) : undefined;
  if (callee.kind === 'name' && iterator) return { kind: 'next', callee, iterator };
  return { kind: 'call', range: span(node) };
}

/** The bound name and its value: `x = v` or the walrus `(x := v)`. */
function bindingSides(node: SyntaxNode): [SyntaxNode | null, SyntaxNode | null] {
  return node.type === 'named_expression'
    ? [node.childForFieldName('name'), node.childForFieldName('value')]
    : [node.childForFieldName('left'), node.childForFieldName('right')];
}

/** A builtin bound under another name, or a plain name copied from another. */
function builtinBinding(
  node: SyntaxNode,
  builtins: ReadonlySet<string>,
): { name: string; builtin: true } | { name: string; source: string } | undefined {
  if (node.type === 'aliased_import') {
    const imported = node.childForFieldName('name');
    const alias = node.childForFieldName('alias');
    return alias && imported && builtins.has(imported.text)
      ? { name: alias.text, builtin: true }
      : undefined;
  }
  const [name, rhs] = bindingSides(node);
  if (name?.type !== 'identifier') return;
  if (rhs?.type === 'attribute') {
    const member = rhs.childForFieldName('attribute');
    return member && builtins.has(member.text) ? { name: name.text, builtin: true } : undefined;
  }
  return rhs?.type === 'identifier' ? { name: name.text, source: rhs.text } : undefined;
}

/** A syntax prefilter keeps ordinary calls out of the durable side channel.
 * Lexical lookup below decides whether a candidate actually denotes the builtin. */
function builtinNames(bindings: readonly SyntaxNode[], builtins: ReadonlySet<string>): Set<string> {
  const names = new Set(builtins);
  const aliases = new Map<string, string[]>();
  for (const node of bindings) {
    const binding = builtinBinding(node, builtins);
    if (binding === undefined) continue;
    if ('builtin' in binding) {
      names.add(binding.name);
      continue;
    }
    const existing = aliases.get(binding.source);
    if (existing) existing.push(binding.name);
    else aliases.set(binding.source, [binding.name]);
  }
  // Set iteration also visits newly inserted alias names, once each.
  for (const name of names) {
    for (const alias of aliases.get(name) ?? []) names.add(alias);
  }
  return names;
}

type RecordWrite = (
  receiver: SyntaxNode | null,
  attribute: string | undefined,
  callee?: Name,
) => void;

function recordAttributeWrite(node: SyntaxNode, record: RecordWrite) {
  const member = node.childForFieldName('attribute')?.text;
  if (
    (member === 'close' || member === 'aclose' || (member && special.has(member))) &&
    pythonAttributeAccessKinds(node).includes('write')
  )
    record(node.childForFieldName('object'), member);
}

/** The grammar reads `type(x).close = f` as a type alias, which never names an attribute. */
function recordTypeAttributeWrite(node: SyntaxNode, record: RecordWrite) {
  const target = node.childForFieldName('left')?.firstNamedChild;
  if (target?.type === 'attribute') record(null, target.childForFieldName('attribute')?.text);
}

function unparenthesized(node: SyntaxNode | null | undefined): SyntaxNode | undefined {
  while (node?.type === 'parenthesized_expression' && !node.hasError) {
    node = node.namedChildren.find((child) => child.type !== 'comment');
  }
  return node ?? undefined;
}

const nonStringKeys = new Set([
  'integer',
  'float',
  'true',
  'false',
  'none',
  'ellipsis',
  'tuple',
  'list',
  'set',
  'dictionary',
  'slice',
]);

/** The object whose instance dictionary `obj.__dict__` or `vars(obj)` names. Null when a
 * splat hides it; undefined for any other expression. */
function dictionaryOwner(node: SyntaxNode | null): SyntaxNode | null | undefined {
  const dictionary = unparenthesized(node);
  if (dictionary?.type === 'attribute') {
    if (dictionary.childForFieldName('attribute')?.text !== '__dict__') return undefined;
    return unparenthesized(dictionary.childForFieldName('object')) ?? null;
  }
  const args =
    dictionary?.type === 'call' &&
    /^(?:builtins\.)?vars$/.test(dictionary.childForFieldName('function')?.text ?? '')
      ? dictionary.childForFieldName('arguments')
      : null;
  return args ? mutationArguments(args)[0] : undefined;
}

/** Instance dictionary entries shadow ordinary methods only under a matching string key. */
function recordDictionaryWrite(node: SyntaxNode, record: RecordWrite) {
  const owner = dictionaryOwner(node.childForFieldName('value'));
  if (owner === undefined || !isPythonSubscriptWrite(node)) return;
  // A comma in a subscription packs a tuple, even with a single key.
  if (node.children.some((child) => child.type === ',')) return;
  recordDictionaryKey(owner, node.childForFieldName('subscript'), record);
}

/** `obj.__dict__.update(close=f)`, `.update({"close": f})` and `.setdefault("close", f)`. */
function recordDictionaryMethod(node: SyntaxNode, record: RecordWrite) {
  const fn = unparenthesized(node.childForFieldName('function'));
  const method = fn?.type === 'attribute' ? fn.childForFieldName('attribute')?.text : undefined;
  if (method !== 'update' && method !== 'setdefault' && method !== '__setitem__') return;
  const owner = dictionaryOwner(fn?.childForFieldName('object') ?? null);
  const args = node.childForFieldName('arguments');
  if (owner === undefined || !args) return;
  if (method === 'update') {
    recordDictionaryUpdate(owner, args, record);
    return;
  }
  const [key] = mutationArguments(args);
  if (key === null) record(owner, undefined);
  else if (key) recordDictionaryKey(owner, key, record);
}

function recordDictionaryUpdate(owner: SyntaxNode | null, args: SyntaxNode, record: RecordWrite) {
  const pending = args.namedChildren.filter((arg) => arg.type !== 'comment');
  for (const arg of pending) {
    if (arg.type === 'keyword_argument') {
      const name = arg.childForFieldName('name')?.text;
      if (name === 'close' || name === 'aclose') record(owner, name);
    } else if (arg.type === 'pair') {
      recordDictionaryKey(owner, arg.childForFieldName('key'), record);
    } else if (arg.type === 'dictionary') {
      pending.push(...arg.namedChildren.filter((child) => child.type !== 'comment'));
    } else {
      // Another mapping, an iterable of pairs or a splat can hold any key.
      record(owner, undefined);
    }
  }
}

function recordDictionaryKey(
  owner: SyntaxNode | null,
  keyNode: SyntaxNode | null,
  record: RecordWrite,
) {
  const key = unparenthesized(keyNode);
  if (!key || nonStringKeys.has(key.type)) return;
  if (
    (key.type === 'string' || key.type === 'concatenated_string') &&
    /^(?:b|br|rb)['"]/i.test(key.text)
  )
    return;
  const method = pythonStringLiteral(key);
  if (method !== undefined && method !== 'close' && method !== 'aclose') return;
  record(owner, method);
}

// A literal tuple/list unpacks positionally. An opaque star makes its own
// position and everything after it uncertain, including a trailing literal.
function mutationArguments(args: SyntaxNode): (SyntaxNode | null)[] {
  const prefix: (SyntaxNode | null)[] = [];
  const pending = [...args.namedChildren].reverse();
  while (pending.length && prefix.length < 2) {
    const arg = pending.pop()!;
    if (
      arg.type === 'comment' ||
      arg.type === 'keyword_argument' ||
      arg.type === 'dictionary_splat'
    )
      continue;
    if (arg.type !== 'list_splat') {
      prefix.push(unparenthesized(arg) ?? null);
      continue;
    }
    const unpacked = unparenthesized(arg.namedChildren.find((child) => child.type !== 'comment'));
    if (unpacked?.type !== 'tuple' && unpacked?.type !== 'list') {
      prefix.push(null);
      break;
    }
    for (let i = unpacked.namedChildCount - 1; i >= 0; i--) pending.push(unpacked.namedChild(i)!);
  }
  return prefix;
}

/** A `__setattr__`/`__delattr__` call. Arity tells the unbound
 * `C.__setattr__(obj, name, value)` from the bound `obj.__setattr__(name, value)`. */
function recordDunderMutatorCall(node: SyntaxNode, record: RecordWrite): boolean {
  const fn = unparenthesized(node.childForFieldName('function'));
  const unbound =
    fn?.type === 'attribute'
      ? dunderMutators.get(fn.childForFieldName('attribute')?.text ?? '')
      : undefined;
  const args = node.childForFieldName('arguments');
  if (unbound === undefined || !args) return false;
  const positional = args.namedChildren.filter(
    (arg) => arg.type !== 'comment' && arg.type !== 'keyword_argument',
  );
  const name = (arg: SyntaxNode | undefined) => {
    const literal = unparenthesized(arg);
    return literal && pythonStringLiteral(literal);
  };
  if (positional.some((arg) => arg.type === 'list_splat' || arg.type === 'dictionary_splat'))
    record(null, undefined);
  else if (positional.length === unbound)
    record(unparenthesized(positional[0]) ?? null, name(positional[1]));
  else if (positional.length === unbound - 1)
    record(unparenthesized(fn!.childForFieldName('object')) ?? null, name(positional[0]));
  return true;
}

function recordMutatorCall(node: SyntaxNode, names: ReadonlySet<string>, record: RecordWrite) {
  if (recordDunderMutatorCall(node, record)) return;
  const callee = value(node.childForFieldName('function'));
  if (
    callee.kind !== 'name' ||
    !(callee.member ? mutators.has(callee.member) : names.has(callee.name))
  )
    return;
  const args = node.childForFieldName('arguments');
  if (!args) return;
  const [receiver, method] = mutationArguments(args);
  if (receiver === null) record(null, undefined, callee);
  else if (receiver && method !== undefined) {
    record(receiver, method === null ? undefined : pythonStringLiteral(method), callee);
  }
}

function valueAssignments(
  bindings: readonly SyntaxNode[],
  nextNames: ReadonlySet<string>,
): CleanupWrites['assignments'] {
  const assignments: CleanupWrites['assignments'] = [];
  for (const assignment of bindings) {
    if (assignment.type === 'aliased_import') continue;
    const [name, right] = bindingSides(assignment);
    if (name?.type !== 'identifier') continue;
    const rhs = value(right, nextNames);
    if (rhs.kind !== 'unknown')
      assignments.push({ declarationRange: span(assignment), value: rhs });
  }
  return assignments;
}

/** Preserve the receiver expression. A spelling alone cannot identify the
 * class a write changes, and a write through opaque code can reach any owner. */
export function pythonCleanupWrites(root: SyntaxNode): CleanupWrites | undefined {
  const writes: CleanupWrites['writes'] = [];
  const bindings = root.descendantsOfType(['aliased_import', 'assignment', 'named_expression']);
  const names = builtinNames(bindings, mutators);
  const nextNames = builtinNames(bindings, nextBuiltin);
  const record: RecordWrite = (receiver, attribute, callee) => {
    const method = attribute === undefined || special.has(attribute) ? '*' : attribute;
    if (method === '*' || method === 'close' || method === 'aclose')
      writes.push({ method, receiver: value(receiver, nextNames), ...(callee && { callee }) });
  };
  for (const node of root.descendantsOfType([
    'attribute',
    'call',
    'subscript',
    'type_alias_statement',
  ])) {
    if (node.type === 'attribute') recordAttributeWrite(node, record);
    else if (node.type === 'type_alias_statement') recordTypeAttributeWrite(node, record);
    else if (node.type === 'subscript') recordDictionaryWrite(node, record);
    else {
      recordDictionaryMethod(node, record);
      recordMutatorCall(node, names, record);
    }
  }
  if (!writes.length) return;
  return { writes, assignments: valueAssignments(bindings, nextNames) };
}

/** Move every recorded range, e.g. from an extracted notebook buffer to the
 * file's own lines, so lexical lookup sees the same positions as the scopes. */
export function mapCleanupWrites(
  writes: CleanupWrites,
  map: (range: Range) => Range,
): CleanupWrites {
  const name = (item: Name): Name => ({ ...item, range: map(item.range) });
  const move = (item: Value): Value => {
    if (item.kind === 'unknown') return item;
    if (item.kind === 'next')
      return { ...item, callee: name(item.callee), iterator: move(item.iterator) };
    return { ...item, range: map(item.range) };
  };
  return {
    writes: writes.writes.map((write) => ({
      ...write,
      receiver: move(write.receiver),
      ...(write.callee && { callee: name(write.callee) }),
    })),
    assignments: writes.assignments.map((assignment) => ({
      declarationRange: map(assignment.declarationRange),
      value: move(assignment.value),
    })),
  };
}

export function* cleanupWriteCalls(writes: CleanupWrites): Iterable<Range> {
  for (const item of [
    ...writes.assignments.map((a) => a.value),
    ...writes.writes.map((w) => w.receiver),
  ]) {
    const v = item.kind === 'next' ? item.iterator : item;
    if (v.kind === 'call') yield v.range;
  }
}

type Scope = NonNullable<ReturnType<ReturnType<typeof buildPositionIndex>['atPosition']>>;
type Claim = ReturnType<typeof lookupNameClaim>;

interface WriteContext {
  readonly file: ParsedFile;
  readonly positions: ReturnType<typeof buildPositionIndex>;
  readonly indexes: ScopeResolutionIndexes;
  readonly assignments: ReadonlyMap<string, Value>;
  readonly builtinImports: ReadonlyMap<string, string>;
  /** Lines of `from module import *`, which can rebind any name imported before them. */
  /** Where each star import starts; `;` can put one after an import on its line. */
  readonly starImports: readonly { line: number; col: number }[];
  readonly workspace: ReadonlyMap<string, ParsedFile>;
  readonly targetAt: (range: Range) => SymbolDefinition | null | undefined;
}

function scopeAt(context: WriteContext, range: Range): Scope | undefined {
  return (
    context.positions.atPosition(context.file.filePath, range.startLine, range.startCol) ??
    undefined
  );
}

function claimAt(context: WriteContext, scope: Scope, name: Name): Claim {
  return lookupNameClaim(scope, name.name, context.indexes, {
    position: name.range,
    purpose: 'value',
  });
}

/** Builtins come from the interpreter and have no in-project definition.
 * Match the selected lexical import to its parsed provenance by exact span.
 * Records the mutators and `next`, which hands out a generator's instance. */
function builtinMutationImports(file: ParsedFile): Map<string, string> {
  const builtinImports = new Map<string, string>();
  for (const imp of file.parsedImports) {
    if (imp.targetRaw !== 'builtins' || !imp.atRange) continue;
    if (
      imp.kind === 'namespace' ||
      ((imp.kind === 'alias' || imp.kind === 'named') &&
        (mutators.has(imp.importedName) || imp.importedName === 'next'))
    ) {
      builtinImports.set(imp.localName + '\0' + sourceRangeKey(imp.atRange), imp.importedName);
    }
  }
  return builtinImports;
}

/** Whether a name no scope binds is one of `builtins`. Under `rebindable` a star
 * import that may bind the name doubts it, and functions run after every module
 * statement, so one anywhere in the file counts. */
function unboundBuiltin(
  context: WriteContext,
  current: Name,
  member: string | undefined,
  builtins: ReadonlySet<string>,
  rebindable: boolean,
): boolean {
  if (rebindable && starImportsMayBind(context, context.file, current.name)) return false;
  return !member && builtins.has(current.name);
}

/** Statement start of an import, which pairs a parsed star import with its edges. */
const statementKey = ({ startLine, startCol }: Range) => `${startLine}:${startCol}`;

interface StarImport {
  readonly atRange?: Range;
  /** Undefined when the index did not resolve the import to an indexed module. */
  readonly targets?: ReadonlySet<string>;
}

interface StarModule {
  readonly stars: readonly StarImport[];
  readonly writesNamespace: boolean;
  readonly listed: ReadonlySet<string> | undefined;
  readonly scope: ParsedFile['scopes'][number] | undefined;
}

/** Facts read for every write, so each module is scanned once per resolution run. */
const starModules = new WeakMap<ScopeResolutionIndexes, Map<string, StarModule>>();

function starModule(context: WriteContext, module: ParsedFile): StarModule {
  const modules = starModules.get(context.indexes) ?? new Map<string, StarModule>();
  starModules.set(context.indexes, modules);
  const facts = modules.get(module.filePath) ?? readStarModule(context, module);
  modules.set(module.filePath, facts);
  return facts;
}

function readStarModule({ indexes }: WriteContext, module: ParsedFile): StarModule {
  const wildcards = module.parsedImports.filter(
    (imp) => imp.kind === 'wildcard' && imp.targetRaw !== 'builtins',
  );
  const targets = new Map<string, Set<string>>();
  if (wildcards.length > 0) {
    indexes.imports.forEachTarget(module.moduleScope, (targetFile, via) => {
      if (via.kind !== 'wildcard-expanded' || !via.atRange) return;
      const key = statementKey(via.atRange);
      const existing = targets.get(key);
      if (existing) existing.add(targetFile);
      else targets.set(key, new Set([targetFile]));
    });
  }
  return {
    stars: wildcards.map(({ atRange }) => ({
      atRange,
      targets: atRange && targets.get(statementKey(atRange)),
    })),
    writesNamespace: module.referenceSites.some(
      (site) => site.kind === 'call' && site.callForm === 'free' && namespaceWriters.has(site.name),
    ),
    listed: readLiteralAll(module),
    scope: module.scopes.find((s) => s.id === module.moduleScope),
  };
}

/** Whether `module` may bind `name` for a `from module import *`, judged from
 * the indexed module alone. Anything the index cannot read counts as binding it:
 * a namespace-writing call, or a star import it cannot trace. */
function moduleMayExport(
  context: WriteContext,
  module: ParsedFile,
  name: string,
  seen: Set<string>,
): boolean {
  if (seen.has(module.filePath)) return false;
  seen.add(module.filePath);
  const { writesNamespace, listed, scope } = starModule(context, module);
  if (writesNamespace) return true;
  if (listed) return listed.has(name);
  // A computed `__all__` leaves no literal, so a module that binds the name is doubted.
  return scope?.bindings.has(name) || starImportsMayBind(context, module, name, undefined, seen);
}

/** Whether a star import of `file` (after `after`, when given) may bind `name`.
 * A star import the index did not resolve to an indexed module may bind it. */
function starImportsMayBind(
  context: WriteContext,
  file: ParsedFile,
  name: string,
  after?: Range,
  seen = new Set<string>(),
): boolean {
  return starModule(context, file).stars.some(({ atRange, targets }) => {
    if (after && atRange && !positionAfter(atRange, after)) return false;
    if (!targets) return true;
    return [...targets].some((path) => {
      const module = context.workspace.get(path);
      return !module || moduleMayExport(context, module, name, seen);
    });
  });
}

/** Whether `range` starts after `anchor`; `;` can put both on one line. */
function positionAfter(range: Range, { startLine, startCol }: Range): boolean {
  return (
    range.startLine > startLine || (range.startLine === startLine && range.startCol > startCol)
  );
}

/** Whether a star import starts after `range`; `;` can put one on the same line. */
function starImportAfter(context: WriteContext, { startLine, startCol }: Range): boolean {
  return context.starImports.some(
    ({ line, col }) => line > startLine || (line === startLine && col > startCol),
  );
}

/** Whether the import at `key` binding `current` names one of `builtins`. */
function importedBuiltin(
  context: WriteContext,
  current: Name,
  member: string | undefined,
  builtins: ReadonlySet<string>,
  key: string,
): boolean {
  const imported = context.builtinImports.get(current.name + '\0' + key);
  return member
    ? imported === 'builtins' && builtins.has(member)
    : imported !== undefined && builtins.has(imported);
}

/** Whether a star import after the explicit import and before the call rebinds
 * the name to a module-level `def`. Only a statement at column 0 always runs, so
 * an indented import or `def` (inside `if` or `try`) is not counted, and a
 * re-exported variable or import may still be the builtin. Doubt keeps it. */
function starImportRebinds(
  context: WriteContext,
  scope: Claim['scope'],
  current: Name,
  imported: Range,
): boolean {
  if (scope?.id !== context.file.moduleScope) return false;
  const stars = lookupBindingsAt(scope.id, current.name, context.indexes).filter(
    ({ origin, via }) =>
      origin === 'wildcard' &&
      via?.atRange?.startCol === 0 &&
      via.atRange.startLine > imported.startLine &&
      via.atRange.startLine < current.range.startLine,
  );
  return (
    stars.length > 0 &&
    stars.every(({ def }) => def.type === 'Function' && def.declarationRange?.startCol === 0)
  );
}

/** One step from a callee spelling: a verdict, or the name it was copied from. */
function builtinStep(
  context: WriteContext,
  current: Name,
  member: string | undefined,
  builtins: ReadonlySet<string>,
  rebindable: boolean,
) {
  const scope = scopeAt(context, current.range);
  if (!scope) return false;
  const claim = claimAt(context, scope, current);
  if (claim.status === 'absent')
    return unboundBuiltin(context, current, member, builtins, rebindable);
  const selected = claim.claims.length === 1 ? claim.claims[0] : undefined;
  if (!selected || claim.scope?.filePath !== context.file.filePath) return false;
  const key = sourceRangeKey(selected.range);
  if (selected.kind === 'import') {
    // Lexical lookup keeps the explicit import; CPython binds the later star import's name.
    if (
      rebindable
        ? starImportsMayBind(context, context.file, current.name, selected.range)
        : starImportAfter(context, selected.range) &&
          starImportRebinds(context, claim.scope, current, selected.range)
    )
      return false;
    return importedBuiltin(context, current, member, builtins, key);
  }
  const rhs = context.assignments.get(key);
  if (rhs?.kind !== 'name' || (member && rhs.member)) return false;
  return rhs;
}

/** Whether a callee spelling denotes one of `builtins`, through imports and copies.
 * `rebindable` doubts an import a later star import may rebind. */
function isBuiltin(
  context: WriteContext,
  start: Name,
  builtins: ReadonlySet<string>,
  rebindable = false,
): boolean {
  let current = start;
  let member = start.member;
  const seen = new Set<Name>();
  while (!seen.has(current)) {
    seen.add(current);
    const step = builtinStep(context, current, member, builtins, rebindable);
    if (typeof step === 'boolean') return step;
    member ??= step.member;
    current = step;
  }
  return false;
}

/** A class exported once by the module a namespace import names. */
function namespaceMemberClass(
  context: WriteContext,
  claim: Claim,
  member: string,
): SymbolDefinition | undefined {
  const namespace = claim.imports.length === 1 ? claim.imports[0] : undefined;
  if (namespace?.kind !== 'namespace' || !namespace.targetModuleScope) return;
  const targets = lookupNameClaim(namespace.targetModuleScope, member, context.indexes, {
    purpose: 'value',
  }).bindings;
  const first = targets[0]?.def;
  return first?.type === 'Class' && targets.every((b) => b.def.nodeId === first.nodeId)
    ? first
    : undefined;
}

type ReceiverStep = { readonly done: SymbolDefinition | undefined } | { readonly next: Value };

/** One step from a receiver name: the class it denotes, or the value it was assigned. */
function receiverNameStep(
  context: WriteContext,
  scope: Scope,
  current: Name,
  yielded: boolean,
): ReceiverStep {
  const claim = claimAt(context, scope, current);
  if (claim.status !== 'resolved') return { done: undefined };
  if (current.member)
    return { done: yielded ? undefined : namespaceMemberClass(context, claim, current.member) };
  const binding = claim.bindings[0]?.def;
  if (
    binding?.type === 'Class' &&
    !yielded &&
    claim.bindings.every((b) => b.def.nodeId === binding.nodeId)
  )
    return { done: binding };
  const local =
    claim.claims.length === 1 && claim.scope?.filePath === context.file.filePath
      ? claim.claims[0]
      : undefined;
  const rhs = local && context.assignments.get(sourceRangeKey(local.range));
  return rhs ? { next: rhs } : { done: undefined };
}

function callTarget(context: WriteContext, range: Range, yielded: boolean) {
  const target = context.targetAt(range);
  const expected = yielded ? 'Function' : 'Class';
  return target?.type === expected ? target : undefined;
}

function resolveWriteReceiver(context: WriteContext, start: Value): SymbolDefinition | undefined {
  let current = start;
  let yielded = false;
  const visited = new Set<Value>();
  while (current.kind !== 'unknown' && !visited.has(current)) {
    visited.add(current);
    if (current.kind === 'call') return callTarget(context, current.range, yielded);
    if (current.kind === 'next') {
      // A wrong `next` would move the write to the wrong owner, so doubt is unknown.
      if (yielded || !isBuiltin(context, current.callee, nextBuiltin, true)) return;
      yielded = true;
      current = current.iterator;
      continue;
    }
    const scope = scopeAt(context, current.range);
    if (!scope) return;
    const step = receiverNameStep(context, scope, current, yielded);
    if ('done' in step) return step.done;
    current = step.next;
  }
}

/** Resolve a write to its class or to the generator that yielded this instance.
 * Missing, ambiguous and cyclic bindings retain an unknown receiver. */
export function cleanupWriteTargets(
  file: ParsedFile,
  writes: CleanupWrites,
  indexes: ScopeResolutionIndexes,
  targetAt: (range: Range) => SymbolDefinition | null | undefined,
  workspace: ReadonlyMap<string, ParsedFile> = new Map(),
) {
  const context: WriteContext = {
    file,
    positions: buildPositionIndex(file.scopes),
    indexes,
    assignments: new Map(
      writes.assignments.map((a) => [sourceRangeKey(a.declarationRange), a.value]),
    ),
    builtinImports: builtinMutationImports(file),
    // A star import with no recorded position may follow any import.
    starImports: file.parsedImports.flatMap((imp) =>
      imp.kind === 'wildcard' && imp.targetRaw !== 'builtins'
        ? [
            imp.atRange
              ? { line: imp.atRange.startLine, col: imp.atRange.startCol }
              : { line: Number.POSITIVE_INFINITY, col: 0 },
          ]
        : [],
    ),
    workspace,
    targetAt,
  };
  return writes.writes
    .filter((w) => !w.callee || isBuiltin(context, w.callee, mutators))
    .map((w) => ({ method: w.method, receiver: resolveWriteReceiver(context, w.receiver) }));
}
