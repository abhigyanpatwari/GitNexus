import {
  makeScopeId,
  type NameClaimResult,
  type ParsedFile,
  type ReferenceSite,
  type Scope,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findClassBindingInScope, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { swiftUnavailableLines } from './conditional-directive-preprocess.js';
import { SWIFT_TYPE_IDENT, startsUppercase } from './identifiers.js';
import { LITERAL_TYPES } from './name-facts.js';
import {
  swiftArgumentLabels,
  swiftParameterLabels,
  swiftRequiresPrivateOwner,
} from './overload-labels.js';
import {
  swiftPositionKey,
  swiftRangeKey,
  type SwiftArgumentFact,
  type SwiftCallFact,
  type SwiftDeclarationFact,
  type SwiftNominalFact,
  type SwiftNominalKind,
  type SwiftOverloadTypeFacts,
  type SwiftValueFact,
} from './overload-type-facts.js';
import { swiftCanAccessFile } from './target-siblings.js';

/** The overload facts of every file in one resolution run. */
interface SwiftTypeIndex {
  readonly files: ReadonlyMap<string, SwiftOverloadTypeFacts>;
  /** How many declarations in the project each name can refer to. */
  readonly counts: ReadonlyMap<string, number>;
  /** Names a file declares at file scope for the whole module to see. */
  readonly global: ReadonlySet<string>;
  /** Nominal types declared outside `#if` groups, in files that parse. */
  readonly nominals: ReadonlyMap<string, SwiftNominalFact>;
  /** Conformances that extensions add. */
  readonly extensionInherits: ReadonlyMap<string, readonly string[]>;
  /** Types whose initializers may be failable. */
  readonly failable: ReadonlySet<string>;
  /** Types that may have members, initializers or conformances the facts do not see. */
  readonly open: ReadonlySet<string>;
  /** The lines of each file inside `#if` groups, which not every build compiles. */
  readonly conditional: ReadonlyMap<string, ReadonlySet<number>>;
  /** The kinds each name is declared as, in any file. */
  readonly kinds: ReadonlyMap<string, ReadonlySet<SwiftNominalKind>>;
  /** How many methods of each base name each type declares in its bodies. */
  readonly methods: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** How many of those are static or class methods. */
  readonly statics: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** How many of the other members of each name each type declares:
   *  properties, cases, member types. */
  readonly fields: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** The types that declare a member of each base name. */
  readonly declaring: ReadonlyMap<string, ReadonlySet<string>>;
  /** Each file's imports. */
  readonly imports: ReadonlyMap<string, string>;
  /** Names a file that does not parse may declare as members of any type. */
  readonly hidden: ReadonlySet<string>;
  readonly closed: Map<string, boolean>;
  readonly totalInitializers: Map<string, boolean>;
  readonly supertypes: Map<string, ReadonlySet<string>>;
}

// Null when the facts cannot rule out a declaration they do not see: a file
// without facts, a freestanding macro at file scope, or an extension of a
// name they cannot place.
const typeIndexes = new WeakMap<ScopeResolutionIndexes, SwiftTypeIndex | null>();

/** Every type an alias stands for, through other aliases. */
function aliasedTypes(aliases: ReadonlyMap<string, ReadonlySet<string>>, alias: string): string[] {
  const seen = new Set<string>();
  const pending = [alias];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const target of aliases.get(next) ?? []) {
      if (seen.has(target)) continue;
      seen.add(target);
      pending.push(target);
    }
  }
  return [...seen];
}

/** Count each base name a type declares a member of. */
function tally(
  table: Map<string, Map<string, number>>,
  type: string,
  names: readonly string[],
): void {
  const byName = table.get(type) ?? new Map<string, number>();
  for (const name of names) byName.set(name, (byName.get(name) ?? 0) + 1);
  table.set(type, byName);
}

export function indexSwiftOverloadTypeFacts(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  fileContents: ReadonlyMap<string, string>,
): void {
  const files = new Map<string, SwiftOverloadTypeFacts>();
  const counts = new Map<string, number>();
  const global = new Set<string>();
  const nominals = new Map<string, SwiftNominalFact>();
  const extensionInherits = new Map<string, string[]>();
  const failable = new Set<string>();
  const open = new Set<string>();
  const conditional = new Map<string, ReadonlySet<number>>();
  const aliases = new Map<string, Set<string>>();
  const hiddenAliases = new Set<string>();
  const extended = new Set<string>();
  const kinds = new Map<string, Set<SwiftNominalKind>>();
  const methods = new Map<string, Map<string, number>>();
  const statics = new Map<string, Map<string, number>>();
  const fields = new Map<string, Map<string, number>>();
  const declaring = new Map<string, Set<string>>();
  const qualified: (readonly [string, string])[] = [];
  const imports = new Map<string, string>();
  const hidden = new Set<string>();
  function recordNominals(facts: SwiftOverloadTypeFacts, lines: ReadonlySet<number>) {
    for (const [name, count] of facts.names) counts.set(name, (counts.get(name) ?? 0) + count);
    for (const name of facts.global) global.add(name);
    for (const nominal of facts.nominals) {
      const known = kinds.get(nominal.name);
      if (known === undefined) kinds.set(nominal.name, new Set([nominal.kind]));
      else known.add(nominal.kind);
      // A declaration in a file that does not parse, or in an `#if` group,
      // is not fully known.
      if (facts.incomplete || lines.has(nominal.line)) open.add(nominal.name);
      else if (!nominals.has(nominal.name)) nominals.set(nominal.name, nominal);
    }
  }

  function recordExtensions(facts: SwiftOverloadTypeFacts) {
    for (const [name, ...inherits] of facts.extensions) {
      if (name === undefined) continue;
      extended.add(name);
      const known = extensionInherits.get(name);
      if (known === undefined) extensionInherits.set(name, inherits);
      else known.push(...inherits);
      if (facts.incomplete) open.add(name);
    }
    for (const [alias, ...targets] of facts.aliases) {
      if (alias === undefined) continue;
      const known = aliases.get(alias) ?? new Set<string>();
      for (const target of targets) known.add(target);
      aliases.set(alias, known);
    }
    for (const name of facts.hiddenAliases ?? []) hiddenAliases.add(name);
  }

  function recordMembers(
    groups: readonly (readonly string[])[],
    totals: Map<string, Map<string, number>>,
  ) {
    for (const [type, ...names] of groups) {
      if (type === undefined) continue;
      tally(totals, type, names);
      for (const name of names) {
        const types = declaring.get(name);
        if (types === undefined) declaring.set(name, new Set([type]));
        else types.add(type);
      }
    }
  }

  function recordFile(filePath: string, facts: SwiftOverloadTypeFacts) {
    files.set(filePath, facts);
    const source = fileContents.get(filePath) ?? '';
    const lines = source.includes('#') ? swiftUnavailableLines(source) : new Set<number>();
    if (lines.size > 0) conditional.set(filePath, lines);
    recordNominals(facts, lines);
    recordExtensions(facts);
    recordMembers(facts.methods, methods);
    // The full method list already records the declaring type of each static.
    for (const [type, ...names] of facts.statics)
      if (type !== undefined) tally(statics, type, names);
    recordMembers(facts.fields, fields);
    qualified.push(...(facts.qualified ?? []));
    imports.set(filePath, facts.imports.join('\n'));
    for (const name of facts.hidden ?? []) hidden.add(name);
    for (const name of facts.failable) failable.add(name);
    for (const name of facts.open) open.add(name);
  }

  function openAliasTargets(name: string) {
    for (const target of aliasedTypes(aliases, name)) open.add(target);
  }

  function markOpenTypes(): boolean {
    // A qualified name is read by its last component, which is the project's
    // type only when the first names one type of the project, module-wide; a
    // module name (`Swift.Sequence`) can lead to a type the facts do not see.
    for (const [qualifier, type] of qualified)
      if (!global.has(qualifier) || counts.get(qualifier) !== 1 || !nominals.has(qualifier))
        open.add(type);
    for (const name of extended) {
      // An extension of an alias extends what the alias stands for.
      if (aliases.has(name)) openAliasTargets(name);
      else if (hiddenAliases.has(name) && !nominals.has(name)) {
        return false;
      }
    }
    // A file that does not parse may extend a type through an alias it names.
    for (const alias of aliases.keys()) if (hidden.has(alias)) openAliasTargets(alias);
    return true;
  }

  for (const file of parsedFiles) {
    const facts = (
      file.captureSideChannel as { overloadTypes?: SwiftOverloadTypeFacts } | undefined
    )?.overloadTypes;
    if (facts === undefined || facts.macros) {
      typeIndexes.set(indexes, null);
      return;
    }
    recordFile(file.filePath, facts);
  }
  if (!markOpenTypes()) {
    typeIndexes.set(indexes, null);
    return;
  }
  typeIndexes.set(indexes, {
    files,
    counts,
    global,
    nominals,
    extensionInherits,
    failable,
    open,
    conditional,
    kinds,
    methods,
    statics,
    fields,
    declaring,
    imports,
    hidden,
    closed: new Map(),
    totalInitializers: new Map(),
    supertypes: new Map(),
  });
}

const PLAIN_TYPE = new RegExp(`^${SWIFT_TYPE_IDENT}$`, 'u');
const TYPE_NAMES = new RegExp(SWIFT_TYPE_IDENT, 'gu');

/** Kinds whose initializer call builds exactly the named type. Enums are
 *  excluded: a raw-value enum's `init(rawValue:)` is failable. */
const BUILDS_ITSELF: ReadonlySet<string> = new Set(['class', 'struct', 'actor']);
const RANKED_OWNERS: ReadonlySet<string> = new Set(['class', 'struct', 'enum', 'actor']);

/** Values Swift binds without a declaration the scope model sees: the error
 *  of a `catch` without a pattern, and the values of property observers and
 *  setters. A property wrapper's storage and projection (`_x`, `$x`) and a
 *  closure's anonymous parameters (`$0`) have no declaration either. */
const IMPLICIT_VALUES: ReadonlySet<string> = new Set(['error', 'newValue', 'oldValue']);
const isImplicitValue = (name: string): boolean =>
  IMPLICIT_VALUES.has(name) || name.startsWith('_') || name.startsWith('$');

function isGeneric(index: SwiftTypeIndex, name: string, seen = new Set<string>()): boolean {
  const nominal = index.nominals.get(name);
  if (nominal === undefined || seen.has(name)) return true;
  seen.add(name);
  return (
    nominal.generic === true ||
    (nominal.outer !== undefined && isGeneric(index, nominal.outer, seen))
  );
}

/**
 * A name the project declares once, at file scope and for the whole module to
 * see. In every file of the module it means that declaration, ahead of any
 * imported type of that name, and no nested, local or generic declaration can
 * shadow it. Swift does not let an extension of a nested type see the outer
 * type's members, and `private` or `fileprivate` declarations stop at their
 * file, so other declarations do not mean the same everywhere.
 */
const isModuleWide = (index: SwiftTypeIndex, name: string): boolean =>
  index.global.has(name) && index.counts.get(name) === 1;

/** The one non-generic nominal type a spelling names in every file of the module. */
function uniqueNominal(index: SwiftTypeIndex, name: string): SwiftNominalFact | undefined {
  if (!PLAIN_TYPE.test(name) || !isModuleWide(index, name) || isGeneric(index, name))
    return undefined;
  return index.nominals.get(name);
}

/**
 * Whether the facts see every member, member type, initializer and
 * conformance of a type: it is declared once, outside `#if` groups, in a file
 * that parses, with built-in attributes only, and it inherits and is nested
 * in such types only (`AnyObject` aside). A supertype from outside the
 * project can bring member types, overloads and initializers the facts do
 * not see, and so can a macro.
 */
function isClosed(index: SwiftTypeIndex, name: string): boolean {
  if (name === 'AnyObject') return true;
  const known = index.closed.get(name);
  if (known !== undefined) return known;
  // A type met again while its own answer is pending counts as open, so no
  // answer rests on a guess; a type can conform to a protocol nested in it.
  index.closed.set(name, false);
  const nominal = index.nominals.get(name);
  const closed =
    nominal !== undefined &&
    index.counts.get(name) === 1 &&
    !index.open.has(name) &&
    (nominal.outer === undefined || isClosed(index, nominal.outer)) &&
    [...(nominal.inherits ?? []), ...(index.extensionInherits.get(name) ?? [])].every((supertype) =>
      isClosed(index, supertype),
    );
  index.closed.set(name, closed);
  return closed;
}

/** Lookup in the body of `context` meets only declarations the facts see. A
 *  protocol's body and extensions also see what conforming types bring
 *  through `Self`, so they never qualify. */
const closedContext = (index: SwiftTypeIndex, context: string | undefined): boolean =>
  context === undefined ||
  (isClosed(index, context) && index.nominals.get(context)?.kind !== 'protocol');

/** A known type: its declaration, the file that declares it, and the name it is written with. */
interface KnownType {
  readonly id: string;
  readonly file: string;
  readonly name: string;
}

/** The declaration a type name resolves to in `scope`, without a global guess. */
function typeIdentity(
  name: string,
  scope: ScopeId,
  indexes: ScopeResolutionIndexes,
): KnownType | undefined {
  const def = findClassBindingInScope(scope, name, indexes, undefined, {
    uniqueQualifiedNameFallback: false,
  });
  return def?.qualifiedName?.split('.').at(-1) === name
    ? { id: def.nodeId, file: def.filePath, name }
    : undefined;
}

/** The supertypes of a closed type, through supertypes and extensions. */
function supertypesOf(index: SwiftTypeIndex, name: string): ReadonlySet<string> {
  const known = index.supertypes.get(name);
  if (known !== undefined) return known;
  const seen = new Set<string>();
  const pending = [name];
  for (let type = pending.pop(); type !== undefined; type = pending.pop()) {
    const direct = [
      ...(index.nominals.get(type)?.inherits ?? []),
      ...(index.extensionInherits.get(type) ?? []),
    ];
    for (const supertype of direct) {
      if (supertype === name || seen.has(supertype)) continue;
      seen.add(supertype);
      pending.push(supertype);
    }
  }
  index.supertypes.set(name, seen);
  return seen;
}

/** No failable initializer in a closed type, its supertypes or their extensions. */
function hasOnlyTotalInitializers(index: SwiftTypeIndex, name: string): boolean {
  const known = index.totalInitializers.get(name);
  if (known !== undefined) return known;
  const total = [name, ...supertypesOf(index, name)].every(
    (type) =>
      type === 'AnyObject' || (!index.failable.has(type) && index.nominals.get(type) !== undefined),
  );
  index.totalInitializers.set(name, total);
  return total;
}

/** The type `T(...)` builds, when it can only build a `T`. */
function constructedType(
  index: SwiftTypeIndex,
  name: string,
  scope: ScopeId,
  indexes: ScopeResolutionIndexes,
): KnownType | undefined {
  const nominal = uniqueNominal(index, name);
  if (nominal === undefined || !BUILDS_ITSELF.has(nominal.kind)) return undefined;
  if (!isClosed(index, name) || !hasOnlyTotalInitializers(index, name)) return undefined;
  return typeIdentity(name, scope, indexes);
}

/**
 * Whether the lookup reached `target` before passing a type body. Inside a
 * type or extension, Swift finds members, inherited ones and those of other
 * extensions included, before anything at file scope. The scope chain holds
 * only the members written in the enclosing body.
 */
function reachedBeforeMembers(
  start: ScopeId,
  target: Scope,
  indexes: ScopeResolutionIndexes,
): boolean {
  const seen = new Set<ScopeId>();
  let scope = indexes.scopeTree.getScope(start);
  while (scope !== undefined && !seen.has(scope.id)) {
    if (scope.id === target.id) return true;
    if (scope.kind === 'Class') return false;
    seen.add(scope.id);
    const parent = scope.lookupPolicy?.parentScope ?? scope.parent;
    scope = parent === null ? undefined : indexes.scopeTree.getScope(parent);
  }
  return false;
}

const isConditional = (index: SwiftTypeIndex, filePath: string, line: number): boolean =>
  index.conditional.get(filePath)?.has(line) ?? false;

/** A local, stored property or global selected by ordinary name lookup. */
function propertyValue(
  index: SwiftTypeIndex,
  claim: NameClaimResult,
  name: string,
): SwiftValueFact | undefined {
  const def = claim.bindings.length === 1 ? claim.bindings[0]?.def : undefined;
  const range = def?.declarationRange;
  if (def?.type !== 'Property' || range === undefined) return undefined;
  if (isConditional(index, def.filePath, range.startLine)) return undefined;
  const value = index.files.get(def.filePath)?.values[
    swiftPositionKey(range.startLine, range.startCol)
  ];
  return value?.name === name ? value : undefined;
}

/** How the value a claim selected was declared, read from the declaration itself. */
function declaredValue(
  index: SwiftTypeIndex,
  claim: NameClaimResult,
  scope: Scope,
  name: string,
): SwiftValueFact | undefined {
  if (claim.status === 'resolved') return propertyValue(index, claim, name);
  if (claim.status !== 'blocked' || claim.bindings.length > 0 || claim.claims.length > 0)
    return undefined;
  if (isConditional(index, scope.filePath, scope.range.startLine)) return undefined;
  const facts = index.files.get(scope.filePath);
  const at = swiftPositionKey(scope.range.startLine, scope.range.startCol);
  if (scope.kind === 'Function') {
    // A parameter of the function whose scope this is.
    const declaration = facts?.declarations[at];
    if (declaration === undefined) return undefined;
    const slot = declaration.names.indexOf(name);
    if (slot < 0 || declaration.names.lastIndexOf(name) !== slot) return undefined;
    if (claim.typeBinding?.source !== 'parameter-annotation') return undefined;
    const type = declaration.types[slot];
    return { name, type, ...(declaration.in === undefined ? {} : { in: declaration.in }) };
  }
  // A local that shadows a parameter opens its scope where its declaration ends.
  const value = scope.kind === 'Block' ? facts?.shadows[at] : undefined;
  return value?.name === name ? value : undefined;
}

/** The member call being resolved: its facts, its reference site and its file. */
interface CallContext {
  readonly index: SwiftTypeIndex;
  readonly call: SwiftCallFact;
  readonly site: ReferenceSite;
  readonly file: string;
  readonly indexes: ScopeResolutionIndexes;
}

/** Whether a position falls inside a `[startLine, startCol, endLine, endCol]` range. */
function within(
  [startLine, startCol, endLine, endCol]: readonly [number, number, number, number],
  line: number,
  col: number,
): boolean {
  const notBeforeStart = line > startLine || (line === startLine && col >= startCol);
  const beforeEnd = line < endLine || (line === endLine && col < endCol);
  return notBeforeStart && beforeEnd;
}

/**
 * Whether unqualified lookup of a member value in the body of the closed type
 * `owner` meets only the one declaration of the name there. Lookup also meets
 * the members of the type's other bodies, of its supertypes, of protocol
 * extensions and of extensions of types from outside the project, static and
 * instance alike: Swift reports a member of the wrong kind as an error rather
 * than look further.
 */
function findsOnlyMember(index: SwiftTypeIndex, owner: string, name: string): boolean {
  if (index.hidden.has(name) || index.fields.get(owner)?.get(name) !== 1) return false;
  if (index.methods.get(owner)?.has(name)) return false;
  const supertypes = supertypesOf(index, owner);
  for (const type of index.declaring.get(name) ?? [])
    if (type !== owner && (supertypes.has(type) || !isConcreteType(index, type))) return false;
  return true;
}

/** Check the source binding count and lexical extent of a local against the scope lookup. */
function visibleAtCall(
  { call, site, file }: CallContext,
  claim: NameClaimResult,
  scope: Scope,
  value: SwiftValueFact,
  bound: number,
): boolean {
  const { region } = call;
  if (region === undefined) return false;
  const resolved = claim.status === 'resolved' ? claim.bindings[0]?.def : undefined;
  const at = claim.status === 'resolved' ? resolved?.declarationRange : scope.range;
  if (at === undefined) return false;
  // A declaration in another file lies outside the one that holds the call.
  const sameFile = (resolved?.filePath ?? scope.filePath) === file;
  const inside = sameFile && within(region, at.startLine, at.startCol);
  if (bound !== (inside ? 1 : 0)) return false;
  return (
    value.visible === undefined ||
    (sameFile && within(value.visible, site.atRange.startLine, site.atRange.startCol))
  );
}

/**
 * The type of the value a name refers to at a call, read from its written
 * declaration. The scope model does not see every binding form (closure
 * parameters, tuple patterns, accessor parameters), so the declaration it
 * finds must be the only binding of the name in the top-level or member
 * declaration that holds the call, or lie outside it with no binding inside.
 * Nor does it see blocks, so a local must be named inside its own, or the
 * members that a type's other bodies, supertypes and protocol extensions
 * declare, so a member must be the only one of its name that lookup meets.
 */
function valueType(
  context: CallContext,
  fact: SwiftArgumentFact | undefined,
): KnownType | undefined {
  const { index, site, indexes } = context;
  const name = fact?.name;
  const bound = fact?.bound;
  if (name === undefined || bound === undefined || context.call.region === undefined)
    return undefined;
  if (isImplicitValue(name)) return undefined;
  const claim = lookupNameClaim(site.inScope, name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  const { scope, typeBinding } = claim;
  if (scope === undefined || typeBinding === undefined || claim.fromTakeover) return undefined;
  if (!reachedBeforeMembers(site.inScope, scope, indexes)) return undefined;
  const value = declaredValue(index, claim, scope, name);
  // Its written type is looked up where it is declared.
  if (value === undefined || !closedContext(index, value.in)) return undefined;
  // A member of the type whose body holds the call.
  if (scope.kind === 'Class' && (value.in === undefined || !findsOnlyMember(index, value.in, name)))
    return undefined;
  if (!visibleAtCall(context, claim, scope, value, bound)) return undefined;
  // The written declaration must agree with the scope model's type fact.
  if (value.constructs !== undefined) {
    if (typeBinding.rawName !== value.constructs) return undefined;
    return constructedType(index, value.constructs, scope.id, indexes);
  }
  if (value.type === undefined || typeBinding.rawName !== value.type) return undefined;
  if (uniqueNominal(index, value.type) === undefined) return undefined;
  return typeIdentity(value.type, scope.id, indexes);
}

function argumentType(context: CallContext, arg: SwiftArgumentFact): KnownType | undefined {
  const { index, site, indexes } = context;
  if (arg.constructs !== undefined)
    return constructedType(index, arg.constructs, site.inScope, indexes);
  return valueType(context, arg);
}

/**
 * The receiver's type, read from source like an argument's: a parameter,
 * local, stored property or global declared with a plain type name or an
 * initializer call, or the type itself for a static member. A receiver
 * expression (`self.sink`, `make()`) is not read.
 */
function receiverType(
  context: CallContext,
): (KnownType & { readonly isType: boolean }) | undefined {
  const { index, call, site, indexes } = context;
  const name = site.explicitReceiver?.name;
  if (name === undefined || call.receiver?.name !== name || !PLAIN_TYPE.test(name))
    return undefined;
  const value = valueType(context, call.receiver);
  if (value !== undefined) return { ...value, isType: false };
  // A value of the name would hide the type; the facts count those only for
  // names that start with an uppercase letter.
  if (!startsUppercase(name) || uniqueNominal(index, name) === undefined) return undefined;
  const type = typeIdentity(name, site.inScope, indexes);
  return type === undefined ? undefined : { ...type, isType: true };
}

function parameterType(
  index: SwiftTypeIndex,
  candidate: SymbolDefinition,
  spelling: string,
  indexes: ScopeResolutionIndexes,
): string | undefined {
  const range = candidate.declarationRange;
  if (range === undefined || uniqueNominal(index, spelling) === undefined) return undefined;
  const scope = makeScopeId({ filePath: candidate.filePath, range, kind: 'Function' });
  return typeIdentity(spelling, scope, indexes)?.id;
}

function declarationOf(
  index: SwiftTypeIndex,
  def: SymbolDefinition,
): SwiftDeclarationFact | undefined {
  const range = def.declarationRange;
  if (range === undefined || isConditional(index, def.filePath, range.startLine)) return undefined;
  return index.files.get(def.filePath)?.declarations[
    swiftPositionKey(range.startLine, range.startCol)
  ];
}

/** File access alone cannot expose an explicitly private method. Methods
 * declared in same-file extensions carry the extended type's owner ID. */
export function swiftPrivateMemberVisible(
  caller: Scope,
  candidate: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
): boolean {
  const owner = candidate.ownerId;
  if (!owner) return true;
  // A macro can disable type ranking, but the written access modifier still
  // applies. Older parse caches carried that modifier only in the type facts.
  const index = typeIndexes.get(indexes);
  const isPrivate =
    swiftRequiresPrivateOwner(indexes, candidate) ??
    (index && declarationOf(index, candidate)?.private);
  if (!isPrivate) return true;
  if (caller.filePath !== candidate.filePath) return false;
  for (
    let scope: Scope | undefined = caller;
    scope;
    scope = indexes.scopeTree.getParent(scope.id)
  ) {
    if (scope.ownedDefs.some((def) => def.nodeId === owner || def.ownerId === owner)) return true;
  }
  return false;
}

/** A method Swift ranks by its parameter types alone, in a concrete, non-generic type. */
function rankedByTypes(
  index: SwiftTypeIndex,
  declaration: SwiftDeclarationFact | undefined,
  arity: number,
): declaration is SwiftDeclarationFact {
  if (
    declaration === undefined ||
    declaration.opaque ||
    declaration.async ||
    declaration.types.length !== arity
  )
    return false;
  const owner =
    declaration.owner === undefined ? undefined : uniqueNominal(index, declaration.owner);
  return owner !== undefined && RANKED_OWNERS.has(owner.kind) && isClosed(index, owner.name);
}

/** A name declared in the project only as a class, struct, enum or actor. */
function isConcreteType(index: SwiftTypeIndex, name: string): boolean {
  const kinds = index.kinds.get(name);
  return kinds !== undefined && !kinds.has('protocol');
}

/**
 * Whether member lookup of `name` on the closed type `receiver` meets only
 * the methods of `owner`, the receiver itself or one of its supertypes.
 * Properties, enum cases and member types of that name join the lookup, and
 * so do the members of the receiver, of every type between it and the owner,
 * of supertypes, of protocol extensions and of extensions of types from
 * outside the project, which a type can conform to without saying so (a
 * payload-free enum to `Hashable`, an actor to `Actor`) or through an
 * extension elsewhere.
 */
function findsOnlyOwnMethods(
  index: SwiftTypeIndex,
  receiver: string,
  owner: string,
  name: string,
  inaccessible: readonly SymbolDefinition[],
): boolean {
  if (index.hidden.has(name) || index.fields.get(owner)?.has(name)) return false;
  const lookup = new Set([receiver, ...supertypesOf(index, receiver)]);
  if (!lookup.has(owner)) return false;
  const hidden = new Map<string, number>();
  for (const def of inaccessible) {
    const type = declarationOf(index, def)?.owner;
    if (type) hidden.set(type, (hidden.get(type) ?? 0) + 1);
  }
  for (const type of index.declaring.get(name) ?? []) {
    if (type === owner || (!lookup.has(type) && isConcreteType(index, type))) continue;
    // Discount only methods ruled out by access or argument labels.
    // An unaccounted declaration or property can still affect lookup.
    if (
      index.fields.get(type)?.has(name) ||
      !hidden.has(type) ||
      hidden.get(type) !== index.methods.get(type)?.get(name)
    )
      return false;
  }
  return true;
}

/** Every type a spelling names means the same in each file of the module
 *  that imports the same modules: the project does not declare it, or
 *  declares it once, module-wide. */
function isStableSpelling(index: SwiftTypeIndex, spelling: string): boolean {
  for (const [name] of spelling.matchAll(TYPE_NAMES))
    if ((index.counts.get(name) ?? 0) > 0 && !isModuleWide(index, name)) return false;
  return true;
}

const sameStrings = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);

function directResult(index: SwiftTypeIndex, file: string, site: ReferenceSite) {
  const context = index.files.get(file)?.expectedResults?.[swiftRangeKey(site.atRange)];
  return typeof context === 'string' ? { type: context } : context;
}

/** Empty argument lists usually need no label lookup. They do participate in
 * result-only overloads, but only the exact call span has that evidence. */
export function swiftCallLabels(
  indexes: ScopeResolutionIndexes,
  file: string,
  site: ReferenceSite,
) {
  if (site.arity !== 0) return swiftArgumentLabels(indexes, file, site.atRange);
  const index = typeIndexes.get(indexes);
  return index && directResult(index, file, site) ? [] : undefined;
}

function stableResult(index: SwiftTypeIndex, type: string): boolean {
  if (!PLAIN_TYPE.test(type) || index.hidden.has(type)) return false;
  if (!index.counts.has(type)) return type !== 'Self' && type !== 'Never';
  const nominal = uniqueNominal(index, type);
  return nominal !== undefined && RANKED_OWNERS.has(nominal.kind);
}

function sameResultOverloadShape(
  first: SwiftDeclarationFact,
  other: SwiftDeclarationFact,
): boolean {
  return (
    other.owner === first.owner &&
    other.isStatic === first.isStatic &&
    other.mutating === first.mutating &&
    other.throws === first.throws &&
    other.async === first.async &&
    sameStrings(other.types, first.types)
  );
}

// A literal can rule out a standard scalar input only when the project
// neither shadows the type nor adds conformances to it. Keep all plausible
// types (e.g. Int and Double for 3) so the result cannot choose between them.
const STANDARD_LITERAL_INPUTS = new Set(['Bool', 'Int', 'UInt', 'String', 'Double', 'Float']);

function knownLiteralInput(index: SwiftTypeIndex, type: string): boolean {
  return (
    STANDARD_LITERAL_INPUTS.has(type) &&
    !index.counts.has(type) &&
    !index.hidden.has(type) &&
    !index.open.has(type) &&
    !index.extensionInherits.get(type)?.length
  );
}

function matchingLiteralInputs(
  index: SwiftTypeIndex,
  candidates: readonly SymbolDefinition[],
  literals: readonly string[],
) {
  const matches: SymbolDefinition[] = [];
  for (const def of candidates) {
    const decl = declarationOf(index, def);
    if (
      !decl ||
      decl.opaque ||
      decl.types.length !== literals.length ||
      def.requiredParameterCount !== literals.length ||
      !decl.types.every((type) => knownLiteralInput(index, type))
    )
      return candidates;
    if (decl.types.every((type, i) => LITERAL_TYPES[literals[i]]?.includes(type)))
      matches.push(def);
  }
  return matches;
}

function resultInputGroup(
  index: SwiftTypeIndex,
  candidates: readonly SymbolDefinition[],
  awaited: boolean,
  literals?: readonly string[],
) {
  const inputs = literals ? matchingLiteralInputs(index, candidates, literals) : candidates;
  if (!inputs.length) return;
  const first = declarationOf(index, inputs[0]);
  if (!first || (first.async && !awaited)) return;
  if (!first.types.every((type) => type && isStableSpelling(index, type))) return;
  return { first, inputs };
}

/** Swift allows overloads with identical inputs but different results. Only
 * compare those declarations after lexical lookup, access and label checks.
 * An alias, a missing fact or a second exact match cannot break the tie. */
export function selectSwiftOverloadByResult(
  candidates: readonly SymbolDefinition[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  hasResultOnlyPair = false,
): SymbolDefinition | undefined {
  const index = typeIndexes.get(indexes);
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  if (!index || !file || isConditional(index, file, site.atRange.startLine)) return;
  const context = directResult(index, file, site);
  const labels = swiftCallLabels(indexes, file, site);
  if (!context || !labels || !stableResult(index, context.type)) return;
  const group = resultInputGroup(
    index,
    candidates,
    !!context.awaited,
    hasResultOnlyPair ? context.literals : undefined,
  );
  if (!group) return;
  const { first, inputs } = group;
  let selected: SymbolDefinition | undefined;
  for (const def of inputs) {
    const declaration = declarationOf(index, def);
    if (
      !declaration ||
      declaration.opaque ||
      !stableResult(index, declaration.result) ||
      // A subclass result can satisfy the same context. Swift can keep
      // both overloads viable even when one spells the expected base.
      supertypesOf(index, declaration.result).has(context.type) ||
      !sameResultOverloadShape(first, declaration) ||
      def.ownerId !== inputs[0].ownerId ||
      declaration.types.length !== labels.length ||
      def.requiredParameterCount !== labels.length ||
      !sameStrings(swiftParameterLabels(indexes, def) ?? [], labels) ||
      !swiftCanAccessFile(file, def.filePath, indexes, 'module') ||
      index.imports.get(file) !== index.imports.get(def.filePath)
    )
      return;
    if (declaration.result !== context.type) continue;
    if (selected) return;
    selected = def;
  }
  if (selected?.ownerId && !hasOwnNode(index, selected, candidates)) return;
  return selected;
}

/** What the graph's node id for a method adds after its name. */
function graphSuffix(index: SwiftTypeIndex, def: SymbolDefinition): string | undefined {
  const range = def.declarationRange;
  if (range === undefined) return undefined;
  return index.files.get(def.filePath)?.nodes[swiftPositionKey(range.startLine, range.startCol)];
}

/**
 * Whether the pick has a graph node of its own, where its edge lands. The
 * graph names a method by its file, type and name and then by a suffix,
 * which leaves out `inout` and `!` and differs only within one type or
 * extension body.
 */
function hasOwnNode(
  index: SwiftTypeIndex,
  pick: SymbolDefinition,
  declared: readonly SymbolDefinition[],
): boolean {
  const suffix = graphSuffix(index, pick);
  if (suffix === undefined) return false;
  return declared.every(
    (method) =>
      method.nodeId === pick.nodeId ||
      method.filePath !== pick.filePath ||
      (graphSuffix(index, method) ?? suffix) !== suffix,
  );
}

interface SwiftOverloadSet {
  /** Label and access checks, including private visibility, already ran at lookup. */
  readonly candidates: readonly SymbolDefinition[];
  readonly declared: readonly SymbolDefinition[];
  readonly inaccessible: readonly SymbolDefinition[];
}

/** All declarations must be accounted for and only parameter types can affect ranking. */
function comparableDeclarations(
  { index, call, site }: CallContext,
  { candidates, declared, inaccessible }: SwiftOverloadSet,
  receiver: KnownType & { readonly isType: boolean },
): SwiftDeclarationFact[] | undefined {
  const declarations = candidates.map((candidate) => declarationOf(index, candidate));
  const ranked: SwiftDeclarationFact[] = [];
  for (const declaration of declarations) {
    if (!rankedByTypes(index, declaration, call.args.length)) return undefined;
    ranked.push(declaration);
  }
  const [first] = ranked;
  const methodOwner = first?.owner;
  if (
    first === undefined ||
    methodOwner === undefined ||
    !isStableSpelling(index, first.result) ||
    ranked.some(
      (declaration) =>
        declaration.owner !== methodOwner ||
        declaration.result !== first.result ||
        (declaration.isStatic === true) !== receiver.isType ||
        declaration.mutating !== first.mutating ||
        declaration.throws !== first.throws,
    )
  )
    return undefined;
  if (
    index.methods.get(methodOwner)?.get(site.name) !== declared.length ||
    // A type-name receiver can also name an instance method, curried.
    (receiver.isType && index.statics.get(methodOwner)?.get(site.name) !== declared.length) ||
    !findsOnlyOwnMethods(index, receiver.name, methodOwner, site.name, inaccessible)
  )
    return undefined;
  const imports = new Set(candidates.map((candidate) => index.imports.get(candidate.filePath)));
  if (imports.size !== 1) return undefined;
  return ranked;
}

/** An unknown argument is harmless only when all overloads require the same stable spelling. */
function comparableArguments(
  context: CallContext,
  ranked: readonly SwiftDeclarationFact[],
  inModule: (file: string) => boolean,
): (KnownType | undefined)[] | undefined {
  const { call, index } = context;
  const known = call.args.map((arg) => argumentType(context, arg));
  if (known.every((type) => type === undefined)) return undefined;
  for (const [slot, type] of known.entries()) {
    if (type !== undefined) {
      if (!inModule(type.file)) return undefined;
      continue;
    }
    const spelling = ranked[0]?.types[slot];
    if (
      spelling === undefined ||
      ranked.some((declaration) => declaration.types[slot] !== spelling)
    )
      return undefined;
    if (!isStableSpelling(index, spelling)) return undefined;
  }
  return known;
}

/**
 * Pick one of several same-arity, same-label member overloads (#4571) when
 * the arguments' written types match one overload's parameter types exactly.
 *
 * An argument's type is known when it is an initializer call `T()` that can
 * only build a `T`, or a parameter, local, stored property or global declared
 * with a plain type name or initialized by such a call. The receiver's type
 * must be known the same way, or the receiver must be the type itself. A
 * known type must be declared once in the project, at file scope and visible
 * to the whole module, so its name means that declaration in every file of
 * the module; the argument's and the parameter's spellings must both resolve
 * to it. Every other slot, and the result, must be written the same in every
 * candidate, with names the project does not declare or declares that way,
 * so the pick takes the arguments as they are where the others need a
 * conversion (an upcast, Optional or `Any`).
 *
 * Swift also ranks by traits that written types do not show, so the selector
 * declines when they could decide the call: generic, `async`, attributed or
 * protocol candidates; static, mutating, throwing or result differences;
 * failable initializers; and candidates in `#if` groups. It declines where
 * Swift may see other candidates, including an instance method of the
 * name on a type-name receiver, which can name it curried
 * (`T.f(t)`); a member of the name other than the owner's own methods, on the
 * receiver's type, any type between it and the owner, a supertype or a
 * protocol; a member value whose name another member in that lookup shares,
 * static or not; and candidates or known types from another module. It also
 * declines where lookup can meet declarations the facts do not see: in or on
 * a type with a supertype from outside the project, an attribute that may be
 * a macro, an extension through an alias or through a qualified name that may
 * be another module's type, or a protocol or `where` context. Calls in a
 * declaration's header, such as a default argument, have no facts: Swift reads
 * them outside the declaration, where the scope model does not.
 * The candidates' files must import the same modules, so a spelling the
 * project does not declare names the same type in each.
 *
 * `declared` is every method of the name the owner has in the semantic
 * model; the facts must count as many, so no overload is unattributed, and
 * none may share the pick's graph node, where its edge would land.
 */
export function selectSwiftOverloadByWrittenTypes(
  owner: SymbolDefinition,
  overloads: SwiftOverloadSet,
  site: ReferenceSite,
  caller: Scope,
  labels: readonly string[],
  indexes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  const { candidates, declared } = overloads;
  const index = typeIndexes.get(indexes);
  if (index == null || candidates.length < 2) return undefined;
  const call = index.files.get(caller.filePath)?.calls[swiftRangeKey(site.atRange)];
  // Label facts are keyed by where a call starts, which chained calls share.
  if (call === undefined || !sameStrings(call.labels, labels)) return undefined;
  if (!closedContext(index, call.in)) return undefined;
  const file = caller.filePath;
  const inModule = (other: string): boolean => swiftCanAccessFile(file, other, indexes, 'module');
  if (!candidates.every((candidate) => inModule(candidate.filePath))) return undefined;
  const context: CallContext = { index, call, site, file, indexes };
  const receiver = receiverType(context);
  if (
    receiver === undefined ||
    receiver.id !== owner.nodeId ||
    !inModule(receiver.file) ||
    !isClosed(index, receiver.name)
  )
    return undefined;
  const ranked = comparableDeclarations(context, overloads, receiver);
  if (!ranked) return undefined;
  const known = comparableArguments(context, ranked, inModule);
  if (!known) return undefined;
  const matching = candidates.filter((candidate, i) =>
    known.every((type, slot) => {
      const spelling = ranked[i]?.types[slot];
      return (
        type === undefined ||
        (spelling !== undefined && parameterType(index, candidate, spelling, indexes) === type.id)
      );
    }),
  );
  const [pick] = matching;
  if (pick === undefined || matching.length !== 1) return undefined;
  return hasOwnNode(index, pick, declared) ? pick : undefined;
}
