/**
 * Persisted IMPORTS edges for Swift `import X`.
 *
 * `import X` binds no name per file: it makes every declaration of module X
 * visible, so resolution keeps every file of X. Persisting a File -> File edge
 * to each of them grows with importers x module size. The edge is kept to a
 * file of X only when the importer reaches something that file declares, by
 * the way Swift reaches it (`name-facts.ts`):
 *   - a top-level declaration, by spelling its name;
 *   - an extension member, by writing its name anywhere (after a dot, or bare
 *     through an implicit `self`), and an extension subscript by its argument
 *     label (`xs[safe: 3]`);
 *   - the declared type of a member the importer writes (a method's result,
 *     a property's type: `Factory().make().run()` reaches `Worker`), and the
 *     type of an implicit `.init(...)`, by a parameter type of a reached
 *     function (any depth, by name) or initializer (by its type);
 *   - a static member or enum case of a type body, by an implicit member
 *     (`.primary`, `case .large:`, `if case .large = size`, `.true`);
 *   - a custom operator, by using its token;
 *   - an overload of a standard operator (top level, in a type body or in an
 *     extension), by using its token on an operand of one of its types: a
 *     type the importer reaches by name or through an alias, the standard
 *     type of a literal it writes, or the declared type of a top-level
 *     function or variable it reaches (`makeVec() + makeVec()`), followed
 *     through aliases (`-> Ints` with `typealias Ints = [Int]`). An operand
 *     of a type is also one of the supertypes and protocols its inheritance
 *     clauses list, through chains of them (`a + b`, `a, b: Sub`, keeps
 *     `+ (Base, Base)`), and a literal is also an operand of each module type
 *     conforming to its `ExpressibleBy…Literal` protocol (`record(1 + 2)`
 *     keeps `Celsius.+`). An operand
 *     `M?`, `[M]`, `Set<M>` or `[K: M]` is an `M` (or `K`) operand, since
 *     every importer has optionals and arrays. An overload in an extension
 *     of a wrapper on `Self`, or over a wrapper of generic types only, is an
 *     operand of the wrapper (of its element when a `where Wrapped == M`
 *     clause fixes one): an importer reaches it with a value of that
 *     wrapper type (`make() - make()` with `make() -> [Int]`, a `[T]` it
 *     writes, an array literal). A key path counts by its root and value
 *     types, or, for a comparison generic over both (`KeyPath<Root, V>`), by
 *     a key-path literal the importer writes;
 *   - an overload of a standard operator that takes any operand (its
 *     parameters typed only by its generic parameters, `Self`, `some P`,
 *     `any P` or a protocol its file declares; at the top level, or in an
 *     extension of a protocol: one its file declares, a standard one such
 *     as `Equatable`, or any type its file does not declare as a struct,
 *     class, enum or actor, since a protocol of another file cannot be told
 *     from a type of another file), by using its token at all;
 *   - every overload of a standard operator, by applying its token to any
 *     operand whose type the facts cannot tell, whatever the other operands
 *     are: a member's, a subscript's or a closure's result, a local of
 *     inferred type, or an implicit member next to one of those
 *     (`Factory().make() + Factory().make()`, `x + make()` with `x` inferred,
 *     `state.phase == .done`). A name (`v + v`, `make() + make()`,
 *     `Model()`) tells its type when a binding with a written type is
 *     visible at the application, when the importer declares a type by it,
 *     or when a candidate file declares it with a type: a top-level function
 *     or variable with a declared type, or, for a capitalized name (which may
 *     be a function too), a type the module declares or extends (not an
 *     extension member). A local bound without a type tells nothing and
 *     shadows any module declaration of its name. A literal, a cast, `self`
 *     or a standard type's initializer (`Int(x)`) tells it from the syntax.
 *     Another operator's value has its operands' type only when no
 *     candidate overload of that operator returns a type none of its
 *     operands has (`(1 + 2) + box` with `+ (Int, Int) -> Box` is untold); a
 *     comparison's is `Bool`. A chain of operators is regrouped by the
 *     standard precedence groups, so `a.id == b.id && done` applies `==` to
 *     members' results and `&&` to `Bool`s;
 *   - for a protocol a type of the importer conforms to (in its declaration
 *     or an extension, also through chains of inheritance clauses), every
 *     file extending the protocol, whose defaults the conformance may take
 *     unnamed (`struct S: P {}`);
 *   - the superclass of a reached class, through chains of them
 *     (`Sub().configure()` reaches `Base`, whose member it calls);
 *   - an extension that adds a conformance, an initializer, a subscript,
 *     `callAsFunction`, a result builder's `build*` method or a
 *     standard-operator overload (or nothing), by
 *     spelling the extended type, or by having a value of it from the
 *     declared result of a reached top-level function or variable
 *     (`label()[0]` with `label() -> String`);
 *   - what a `typealias` of a candidate file stands for, once the importer
 *     writes the alias's name: the names on the alias's right count as
 *     written by the importer, through chains of aliases in any of its
 *     candidate files, of any of its `import` statements. That reaches the
 *     aliased type's file, a type nested in an extension, and the extension
 *     files of the aliased type. An alias in a type body, a protocol body or
 *     an extension counts once the importer also reaches that type (the
 *     extended type, for an extension); an alias in a file whose
 *     declarations are unknown counts by its name alone;
 *   - any file the importer's resolved references land in (`resolvedFilesOf`:
 *     its CALLS, ACCESSES, EXTENDS and IMPLEMENTS edges), such as a member
 *     reached through a value of a type it never spells (`h.runner.state`,
 *     `let t = make(); t.run()`) or an inherited member (`s.configure()`).
 * The aliases, inheritance clauses and bases of the importer's own modules'
 * files, its own file included, are followed as a candidate file's are, and
 * so are their functions' results and parameter types and their types'
 * members for the values the importer has, though those files are never
 * targets.
 * The answer for a pair depends on the importer, the target, the alias files
 * the importer reaches, the files of the top-level functions and variables
 * whose declared types it reaches, and the files its resolved references
 * land in; it keeps all of those, and nothing else decides. A target without
 * facts, or whose declarations the facts do not fully model (a parse error
 * that can hide declarations, an unknown declaration form, a failure while
 * gathering), is kept for every importer. Finalized imports, and so name
 * resolution, are unchanged. Each grouped module list is indexed by name once
 * per run and shared by its importers, so an importer costs one lookup per
 * name it reaches and list, not one test per candidate file. An importer
 * inside the module it imports gets its own subset of the module's list and
 * is answered from the shared index; a list no other importer shares is
 * indexed, used and dropped.
 *
 * The match is by name, not by resolution, so it can keep a file the importer
 * does not use:
 *   - an importer that writes an implicit member such as `.none` or
 *     `.default` keeps every file of the module that declares a static
 *     member or enum case of that name (a name match cannot tell `.none` of
 *     Optional from a module enum's `case none`); the cost is bounded by the
 *     files declaring the implicit names the importer writes, which is every
 *     file of a module that declares such a name in each file;
 *   - an importer that writes a name `name` keeps every extension file of the
 *     module that declares a member `name`;
 *   - an importer that uses an operator token on an operand of a common type
 *     (`String`, `Int`) keeps every file of the module that overloads the
 *     token for that type;
 *   - an importer that uses an operator token keeps every file of the module
 *     that overloads it for any operand, and one that applies it to an
 *     operand of a type the facts cannot tell keeps every file of the module
 *     that overloads it. A file overloading a common token (`==`, `+`) in a
 *     widely imported module is then kept by most of its importers: the
 *     price of keeping candidates for operands the facts cannot type.
 * Known drops (the edge is dropped while resolution still sees the file),
 * each where resolution records no CALLS or ACCESSES into the file either:
 *   - peers of a macro applied in a file whose macro declaration is in no
 *     file of the run (an SDK macro), and what a macro's expansion uses
 *     beyond its `named` peers when its names are not `arbitrary`.
 * A peer a macro adds is declared where the macro is applied (`named`,
 * `prefixed`, `suffixed`, `overloaded` names; `arbitrary` keeps the applying
 * file for every importer). An importer applying a macro keeps the files
 * declaring its `named` peers, and the macro's whole module when it may add
 * `arbitrary` names, as `main` does.
 * A member or subscript applied to a value whose type neither the syntax nor
 * a candidate declaration tells (`visit { $0.run() }`, a chain's member, a
 * generic result) keeps every file declaring or extending a member of that
 * name, never the whole module. So does one applied through a chain with a
 * link the value walk cannot follow, though its root is typed: a member a
 * candidate file declares without a type (`var runner = Runner.shared`) or
 * with one the walk does not follow (a generic parameter, an associated
 * type, an alias, an SDK type), a member no file declares that the standard
 * library does not give the chain as it is (`map { }`), or the result of a
 * call of a call. An element, a wrapped value or a count is followed as it
 * is, as is a member declared with types the walk follows.
 * An implicit `.init(...)` no spelled type tells (an annotated constant, a
 * declared result) is told by the function whose argument it is, when a
 * candidate file declares one by that name, and by the member it is assigned
 * to, when a candidate file declares one with types the walk follows. For
 * any other context the importer keeps every file of its candidate modules,
 * since the initializer may be an implicit memberwise or default one no file
 * declares.
 * A file whose gathering failed has its aliases read the way an unknown
 * file's are; when that fails too, what they stand for is lost, and every
 * importer of its module keeps every file of it.
 * An importer with a parse error, or whose uses failed to gather, keeps every
 * edge of its imports, as `main` does.
 * The same name in different Unicode normal forms (NFC/NFD) is no drop:
 * swiftc 6.4.3 does not unify them either (`cannot find 'café' in scope`).
 */

import type { ImportEdge, ParsedFile } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { onDemandTargetLists } from '../../scope-resolution/graph-bridge/on-demand-targets.js';
import {
  readSwiftNameFacts,
  STANDARD_TYPES,
  UNTOLD_RESULT,
  WRAPPER_TYPES,
  type SwiftAlias,
  type SwiftNameFacts,
} from './name-facts.js';
import { swiftSharedModuleAnswer } from './import-target.js';
import { swiftModuleFilesOf } from './target-siblings.js';

/** The edge kind of `import X`; `import struct X.Y` is `named` and always kept. */
export const SWIFT_ON_DEMAND_IMPORT_KINDS: readonly ImportEdge['kind'][] = ['namespace'];
const KINDS: ReadonlySet<ImportEdge['kind']> = new Set(SWIFT_ON_DEMAND_IMPORT_KINDS);

/** Files by name; a name most files share with no other file is stored as
 *  the file itself, which keeps an index of a large module small. */
type Files = string | string[];
type FilesByName = Map<string, Files>;

/** An alias with the file that declares it. */
type IndexedAlias = SwiftAlias & { readonly file: string };

/** One candidate list, indexed by the names that reach its files. */
interface ListIndex {
  /** The list's files. */
  readonly files: readonly string[];
  /** Files without known declarations: kept for every importer. */
  readonly unknown: readonly string[];
  /** Reached by an identifier: top-level names, extended types, extension
   *  members. */
  readonly byId: FilesByName;
  /** Reached by an implicit member: statics and enum cases. */
  readonly byImplicit: FilesByName;
  /** Reached by an operator token: custom operators. */
  readonly byOp: FilesByName;
  /** Standard-operator overloads, by operand type, then by token. */
  readonly byOperand: Map<string, FilesByName>;
  /** Standard-operator overloads for any operand, by token. */
  readonly anyOperand: FilesByName;
  /** Every standard-operator overload, by token. */
  readonly byToken: FilesByName;
  /** Tokens with an overload of a result type none of its operands has. */
  readonly retypes: Set<string>;
  /** Types the list's files declare or extend. */
  readonly types: Set<string>;
  /** Declared types of top-level functions and variables, by name. */
  readonly results: Map<string, ReadonlySet<string>[]>;
  /** The names a type's (or protocol's) inheritance clauses list, by type. */
  readonly supers: Map<string, Set<string>>;
  /** A class's superclass (the first name its clause lists), by class. */
  readonly bases: Map<string, Set<string>>;
  /** Files extending a type, by the extended type. */
  readonly byExtended: FilesByName;
  /** Files whose extension of a type is used through a value of it without
   *  a name (`extTypes`), by the extended type. */
  readonly byExtType: FilesByName;
  /** Parameter types of functions (by name) and initializers (by type). */
  readonly params: Map<string, Set<string>>;
  /** Files declaring or extending a member (or `subscript`), by its name. */
  readonly byMember: FilesByName;
  /** Members of type bodies and extensions, by owner then member: the
   *  files declaring them and their declared types. */
  readonly members: Map<string, Map<string, MemberEntry>>;
  /** The types (and protocols) whose inheritance clauses list a name, by
   *  that name: `supers` reversed. */
  readonly subs: Map<string, Set<string>>;
  /** The aliases of the list's files, by alias name. */
  readonly aliases: ReadonlyMap<string, readonly IndexedAlias[]>;
  /** What the members of a name declare, whatever their owners: whether one
   *  has no declared type, and the types of the others. */
  readonly memberTypes: Map<string, MemberTypes>;
  /** Whether a file of the list lost its aliases (gathering failed twice). */
  lostAliases: boolean;
}

/** The declared types of the members of one name. */
interface MemberTypes {
  bare: boolean;
  readonly types: Set<string>;
}

function addFile(index: FilesByName, name: string, file: string): void {
  const files = index.get(name);
  if (files === undefined) index.set(name, file);
  else if (typeof files === 'string') {
    if (files !== file) index.set(name, [files, file]);
  } else if (files.at(-1) !== file) files.push(file);
}

function addAll(index: FilesByName, names: ReadonlySet<string>, file: string): void {
  for (const name of names) addFile(index, name, file);
}

/** Append `value` to the list `map` holds for `key`. */
function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
}

function indexList(
  list: readonly string[],
  factsOf: (file: string) => SwiftNameFacts | undefined,
  macros: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): ListIndex {
  const index = {
    files: list,
    unknown: [] as string[],
    byId: new Map() as FilesByName,
    byImplicit: new Map() as FilesByName,
    byOp: new Map() as FilesByName,
    byOperand: new Map<string, FilesByName>(),
    anyOperand: new Map() as FilesByName,
    byToken: new Map() as FilesByName,
    retypes: new Set<string>(),
    types: new Set<string>(),
    results: new Map<string, ReadonlySet<string>[]>(),
    supers: new Map<string, Set<string>>(),
    bases: new Map<string, Set<string>>(),
    byExtended: new Map() as FilesByName,
    byExtType: new Map() as FilesByName,
    params: new Map<string, Set<string>>(),
    members: new Map<string, Map<string, MemberEntry>>(),
    byMember: new Map() as FilesByName,
    subs: new Map<string, Set<string>>(),
    aliases: new Map<string, IndexedAlias[]>(),
    memberTypes: new Map<string, MemberTypes>(),
    lostAliases: false,
  };
  for (const file of new Set(list)) {
    const facts = factsOf(file);
    for (const alias of facts?.aliases ?? []) pushTo(index.aliases, alias.name, { ...alias, file });
    if (facts?.aliasesLost === true) index.lostAliases = true;
    const declares = facts?.declares;
    if (declares === undefined) index.unknown.push(file);
    else {
      indexDeclarations(index, declares, file);
      addMacroPeers(index, declares.applied, macros, file);
    }
  }
  for (const [type, names] of index.supers) for (const name of names) addTo(index.subs, name, type);
  return index;
}

/** Literal protocols, by the standard type their literals have
 *  (`uses.literals`). */
const LITERAL_PROTOCOLS: ReadonlyMap<string, string> = new Map([
  ['ExpressibleByIntegerLiteral', 'Int'],
  ['ExpressibleByFloatLiteral', 'Double'],
  ['ExpressibleByBooleanLiteral', 'Bool'],
  ['ExpressibleByStringLiteral', 'String'],
  ['ExpressibleByStringInterpolation', 'String'],
  ['ExpressibleByExtendedGraphemeClusterLiteral', 'String'],
  ['ExpressibleByUnicodeScalarLiteral', 'String'],
  ['ExpressibleByArrayLiteral', 'Array'],
  ['ExpressibleByDictionaryLiteral', 'Dictionary'],
  ['ExpressibleByNilLiteral', 'Optional'],
]);

/** Add `value` to the set `map` holds for `key`, when there is a key. */
function addTo(map: Map<string, Set<string>>, key: string | undefined, value: string): void {
  if (key === undefined) return;
  const values = map.get(key);
  if (values === undefined) map.set(key, new Set([value]));
  else values.add(value);
}

/** Every type of `lists` whose inheritance clauses list one of `names`,
 *  through chains of them across the lists (`Kelvin: Temp` in one import,
 *  `Temp: ExpressibleByIntegerLiteral` in another). */
function conformersOf(names: Iterable<string>, lists: readonly ListIndex[]): Set<string> {
  const found = new Set<string>();
  const pending = [...names];
  for (let name = pending.pop(); name !== undefined; name = pending.pop())
    for (const index of lists)
      for (const sub of index.subs.get(name) ?? [])
        if (!found.has(sub)) {
          found.add(sub);
          pending.push(sub);
        }
  return found;
}

/** Every name the inheritance clauses of `types` list in `lists`, through
 *  chains of them, without `types` themselves. */
function supertypesOf(types: Iterable<string>, lists: readonly ListIndex[]): Set<string> {
  const found = new Set<string>();
  const pending = [...types];
  for (let name = pending.pop(); name !== undefined; name = pending.pop())
    for (const index of lists)
      for (const sup of index.supers.get(name) ?? [])
        if (!found.has(sup)) {
          found.add(sup);
          pending.push(sup);
        }
  return found;
}

/** The names a macro applied in `file` adds (`@AddMaker struct Thing` adds
 *  `makeThing`), declared by `file`; a macro that may add any name keeps
 *  `file` for every importer. */
function addMacroPeers(
  index: { readonly unknown: string[]; readonly byId: FilesByName },
  applied: ReadonlyMap<string, ReadonlySet<string>>,
  macros: ReadonlyMap<string, ReadonlySet<string>>,
  file: string,
): void {
  for (const [attribute, declared] of applied)
    for (const spec of macros.get(attribute) ?? []) {
      if (spec === 'arbitrary') index.unknown.push(file);
      else for (const name of peerNames(spec, declared)) addFile(index.byId, name, file);
    }
}

/** The names one `names:` spec introduces for the declarations `declared`. */
function peerNames(spec: string, declared: ReadonlySet<string>): string[] {
  const colon = spec.indexOf(':');
  if (colon < 0) return [...declared];
  const kind = spec.slice(0, colon);
  const affix = spec.slice(colon + 1);
  if (kind === 'named') return [affix];
  return [...declared].map((name) => (kind === 'prefixed' ? affix + name : name + affix));
}

/** Every macro of the run (all files' facts, read once per run). */
function runMacros(
  run: RunIndexes,
  indexes: ScopeResolutionIndexes,
  factsOf: (file: string) => SwiftNameFacts | undefined,
): ReadonlyMap<string, ReadonlySet<string>> {
  if (run.macros !== undefined) return run.macros;
  const macros = new Map<string, Set<string>>();
  for (const file of indexes.moduleScopes?.byFilePath.keys() ?? [])
    for (const [name, specs] of factsOf(file)?.declares?.macros ?? [])
      for (const spec of specs) addTo(macros, name, spec);
  run.macros = macros;
  return macros;
}

/** A macro the importer applies (it writes its name) may expand to uses of
 *  what its `named(…)` peers name, and, with `arbitrary` names, of anything
 *  of the module declaring it: those files are kept. */
function keepAppliedMacros(
  candidates: readonly ListIndex[],
  lists: readonly ListIndex[],
  written: ReadonlySet<string>,
  macros: ReadonlyMap<string, ReadonlySet<string>>,
  kept: Set<string>,
): void {
  for (const name of written)
    for (const spec of macros.get(name) ?? []) {
      if (spec.startsWith('named:')) keepDeclaring(lists, spec.slice('named:'.length), kept);
      else if (spec === 'arbitrary') keepDeclaringModules(candidates, name, kept);
    }
}

/** Keep the files of `lists` declaring `name`. */
function keepDeclaring(lists: readonly ListIndex[], name: string, kept: Set<string>): void {
  for (const index of lists) keepAll(kept, index.byId.get(name));
}

/** Keep every file of each candidate list declaring `name`. */
function keepDeclaringModules(
  candidates: readonly ListIndex[],
  name: string,
  kept: Set<string>,
): void {
  for (const index of candidates) if (index.byId.has(name)) keepAll(kept, index.files);
}

/** Index what one file of known declarations declares. */
function indexDeclarations(
  index: Omit<ListIndex, 'unknown' | 'aliases' | 'lostAliases'>,
  declares: NonNullable<SwiftNameFacts['declares']>,
  file: string,
): void {
  addAll(index.byId, declares.top, file);
  addAll(index.byId, declares.extTypes, file);
  addAll(index.byId, declares.ext, file);
  addAll(index.byImplicit, declares.statics, file);
  addAll(index.byOp, declares.ops, file);
  for (const [name, types] of declares.results) pushTo(index.results, name, types);
  addRows(index.supers, declares.supers);
  addRows(index.bases, declares.bases);
  addAll(index.byExtended, declares.extended, file);
  addAll(index.byExtType, declares.extTypes, file);
  addRows(index.params, declares.params);
  for (const [key, types] of declares.members) indexMember(index, key, types, file);
  addAll(index.anyOperand, declares.anyOps, file);
  addAll(index.byToken, declares.anyOps, file);
  for (const token of declares.retypeOps) index.retypes.add(token);
  for (const type of declares.types) index.types.add(type);
  for (const type of declares.extTypes) index.types.add(type);
  indexStandardOperators(index, declares.stdOps, file);
}

/** Add each name of each row to the set `into` holds for the row's key. */
function addRows(
  into: Map<string, Set<string>>,
  rows: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  for (const [key, names] of rows) for (const name of names) addTo(into, key, name);
}

/** Index the standard-operator overloads of a file: by token, and by token
 *  within each operand type. */
function indexStandardOperators(
  index: Pick<ListIndex, 'byToken' | 'byOperand'>,
  stdOps: ReadonlyMap<string, ReadonlySet<string>>,
  file: string,
): void {
  for (const [op, types] of stdOps) {
    addFile(index.byToken, op, file);
    for (const type of types) addFile(operandIndex(index.byOperand, type), op, file);
  }
}

/** The overloads of one operand type, by token (created when absent). */
function operandIndex(byOperand: Map<string, FilesByName>, type: string): FilesByName {
  let byToken = byOperand.get(type);
  if (byToken === undefined) {
    byToken = new Map();
    byOperand.set(type, byToken);
  }
  return byToken;
}

/** Per run (one `indexes` per run, so an index lives only while its run
 *  does): the indexes kept for reuse, and the lists seen once. */
interface RunIndexes {
  readonly byList: WeakMap<readonly string[], ListIndex>;
  readonly seen: WeakSet<readonly string[]>;
  /** Every macro of the run with what its `names:` clauses introduce,
   *  read once: a macro is usually declared in a module its users' importers
   *  never import. */
  macros?: ReadonlyMap<string, ReadonlySet<string>>;
}
const runIndexes = new WeakMap<object, RunIndexes>();

function runFor(indexes: object): RunIndexes {
  let run = runIndexes.get(indexes);
  if (run === undefined) {
    run = { byList: new WeakMap(), seen: new WeakSet() };
    runIndexes.set(indexes, run);
  }
  return run;
}

/** The index answering `list`. A module's shared answer is indexed once and
 *  kept; an importer inside the module it imports, whose answer is its own
 *  subset of the shared one, is answered from the shared index (the extra
 *  files it may select are not its targets, so no edge follows from them).
 *  Any other list is kept only once a second importer asks for it: a list
 *  one importer owns is indexed, used and dropped, so nothing grows with the
 *  number of such importers. */
function indexFor(
  run: RunIndexes,
  list: readonly string[],
  factsOf: (file: string) => SwiftNameFacts | undefined,
): ListIndex {
  const shared = swiftSharedModuleAnswer(list);
  const key = shared ?? list;
  const known = run.byList.get(key);
  if (known !== undefined) return known;
  const index = indexList(key, factsOf, run.macros);
  if (shared !== undefined || run.seen.has(key)) run.byList.set(key, index);
  else run.seen.add(key);
  return index;
}

function keepAll(kept: Set<string>, files: Files | readonly string[] | undefined): void {
  if (typeof files === 'string') kept.add(files);
  else if (files !== undefined) for (const file of files) kept.add(file);
}

/** `ScopeResolver.onDemandImportTargets` for Swift. Undefined (keep every
 * edge) when the importer carries no usable name facts.
 *
 * The names the importer writes are followed through the aliases of its
 * candidate files, in all its lists, until no new name appears; each name is
 * looked up once per list (a visited set), so a chain or a cycle of aliases
 * ends. The cost per importer is one lookup per name it reaches and list,
 * not one test per candidate file. */
export function swiftOnDemandImportTargets(
  parsed: ParsedFile,
  indexes: ScopeResolutionIndexes,
  parsedFileOf: (filePath: string) => ParsedFile | undefined,
  resolvedFilesOf?: (filePath: string) => ReadonlySet<string>,
): ReadonlySet<string> | undefined {
  const facts = readSwiftNameFacts(parsed);
  const uses = facts?.uses;
  if (uses === undefined) return undefined;
  const run = runFor(indexes);
  const factsOf = (file: string) => {
    const target = parsedFileOf(file);
    return target === undefined ? undefined : readSwiftNameFacts(target);
  };
  const macros = runMacros(run, indexes, factsOf);
  const candidates = [
    ...new Set(
      onDemandTargetLists(parsed, indexes, KINDS).map((list) => indexFor(run, list, factsOf)),
    ),
  ];
  const lists = [...candidates, ...ownModuleIndexes(run, parsed, indexes, factsOf)];
  const kept = new Set<string>();
  keepSpelledNames(candidates, lists, uses, kept);
  const reached = reachNames(lists, uses.ids, kept);
  keepAppliedMacros(candidates, lists, uses.ids, macros, kept);
  // The declared results of what it reaches, in candidate files and, for a
  // name it does not declare itself (a call of its own name binds there), in
  // its own modules' files: operands of its operators, and values it has.
  const declared = facts?.declares?.top;
  const scope = (name: string) => (declared?.has(name) === true ? candidates : lists);
  const results = new Set<string>();
  for (const name of reached)
    for (const index of scope(name)) addResultTypes(index.results.get(name), results);
  const values = new Set(results);
  // An implicit `.init(...)` may be of a parameter type of what it reaches.
  if (uses.implicit.has('init')) addParameterTypes(reached, scope, values);
  keepValueMembers(lists, reached, values, kept);
  keepOpaqueChains(lists, uses.chains, kept);
  keepUntoldInits(candidates, lists, uses.inits, kept);
  keepOverloads(lists, uses, reached, results, kept);
  keepConformanceDefaults(lists, facts?.declares, uses.ids, kept);
  // A file resolution reached (a member through a value of a type the
  // importer never spells, an inherited member) is kept by that evidence.
  for (const file of resolvedFilesOf?.(parsed.filePath) ?? []) kept.add(file);
  // An importer answered from its module's shared index never targets itself.
  kept.delete(parsed.filePath);
  return kept;
}

/** Keep the files without known declarations (and every file of a module
 *  with a file whose aliases are lost), the files declaring an implicit
 *  member the importer writes, and those declaring an operator it uses. */
function keepSpelledNames(
  candidates: readonly ListIndex[],
  lists: readonly ListIndex[],
  uses: NonNullable<SwiftNameFacts['uses']>,
  kept: Set<string>,
): void {
  // What an alias of a file that lost them stands for is unknown: every file
  // of its module may be what the importer reaches through it.
  for (const index of candidates) if (index.lostAliases) keepAll(kept, index.files);
  for (const index of lists) {
    keepAll(kept, index.unknown);
    for (const name of uses.implicit) keepAll(kept, index.byImplicit.get(name));
    for (const op of uses.ops) keepAll(kept, index.byOp.get(op));
  }
}

/** Add to `values` the parameter types of each function (by name) and
 *  initializer (by type) the importer reaches. */
function addParameterTypes(
  reached: ReadonlySet<string>,
  scope: (name: string) => readonly ListIndex[],
  values: Set<string>,
): void {
  for (const name of reached)
    for (const index of scope(name))
      for (const type of index.params.get(name) ?? []) values.add(type);
}

/** What the files of the importer's own modules (its own file included)
 *  say about the names it writes: their aliases, inheritance clauses and
 *  bases, as a candidate file's would (`typealias RunnerAlias = Runner`,
 *  `class Mine: Shape2` beside it), and, for the values it has, their
 *  functions' results and parameter types and their types' members
 *  (`helperBag()[0]`). Nothing else of them counts: they are never targets
 *  of its imports. One view per module list, each indexed once per run;
 *  none before the modules' files are known. */
function ownModuleIndexes(
  run: RunIndexes,
  parsed: ParsedFile,
  indexes: ScopeResolutionIndexes,
  factsOf: (file: string) => SwiftNameFacts | undefined,
): ListIndex[] {
  return (swiftModuleFilesOf(indexes, parsed.filePath) ?? []).map((files) => {
    const { aliases, supers, bases, results, params, members, memberTypes } = indexFor(
      run,
      files,
      factsOf,
    );
    return {
      ...indexList([], factsOf),
      aliases,
      supers,
      bases,
      results,
      params,
      members,
      memberTypes,
    };
  });
}

/** A member of a type body or extension: the files declaring it, and its
 *  declared types. */
interface MemberEntry {
  readonly files: Set<string>;
  readonly types: Set<string>;
}

/** Index a member of a type body or extension: its owner's table, the files
 *  declaring a member of its name, and what members of its name declare. */
function indexMember(
  index: Pick<ListIndex, 'members' | 'byMember' | 'memberTypes'>,
  key: string,
  types: ReadonlySet<string>,
  file: string,
): void {
  addMember(index.members, key, types, file);
  const name = key.slice(key.indexOf('.') + 1);
  addFile(index.byMember, name, file);
  let declared = index.memberTypes.get(name);
  if (declared === undefined) {
    declared = { bare: false, types: new Set() };
    index.memberTypes.set(name, declared);
  }
  if (types.size === 0) declared.bare = true;
  for (const type of types) declared.types.add(type);
}

function addMember(
  members: Map<string, Map<string, MemberEntry>>,
  key: string,
  types: ReadonlySet<string>,
  file: string,
): void {
  const dot = key.indexOf('.');
  const owner = key.slice(0, dot);
  const name = key.slice(dot + 1);
  let byName = members.get(owner);
  if (byName === undefined) {
    byName = new Map();
    members.set(owner, byName);
  }
  let entry = byName.get(name);
  if (entry === undefined) {
    entry = { files: new Set(), types: new Set() };
    byName.set(name, entry);
  }
  entry.files.add(file);
  for (const type of types) entry.types.add(type);
}

/** Follow the values the importer has: of the types it spells, and of
 *  `values` (the declared results of the functions and variables it
 *  reaches, and, when it writes an implicit `.init(...)`, the parameter
 *  types of the functions and initializers it reaches). A member it writes on such a
 *  value keeps the files declaring the member and gives a value of the
 *  member's declared type (`Factory3().make().run()` keeps `Worker.run`'s
 *  file; `h.runner = .init(fast: true)` keeps `Runner3.init`'s). A value's
 *  type it never spells also keeps what extensions of the type add without
 *  a name (`label()[0]`, `items()[0]`). Standard wrappers count by their
 *  elements. */
function keepValueMembers(
  lists: readonly ListIndex[],
  reached: ReadonlySet<string>,
  values: ReadonlySet<string>,
  kept: Set<string>,
): void {
  const have = new Set<string>();
  const pending: string[] = [];
  const add = (type: string) => {
    if (WRAPPER_TYPES.has(type) || reached.has(type) || have.has(type)) return;
    have.add(type);
    pending.push(type);
  };
  const visit = (type: string, spelled: boolean) => {
    for (const index of lists) {
      if (!spelled) keepAll(kept, index.byExtType.get(type));
      for (const [member, entry] of index.members.get(type) ?? []) {
        if (!reached.has(member)) continue;
        for (const file of entry.files) kept.add(file);
        for (const memberType of entry.types) add(memberType);
      }
    }
  };
  for (const type of values) add(type);
  for (const name of reached) visit(name, true);
  for (let type = pending.pop(); type !== undefined; type = pending.pop()) visit(type, false);
}

/** Every name the importer writes, and every name an alias it reaches stands
 *  for; the files declaring any of them are kept. An alias in a type body
 *  stands for its right side only once its owner is reached too; until then
 *  it waits on the owner's name. */
function reachNames(
  lists: readonly ListIndex[],
  written: ReadonlySet<string>,
  kept: Set<string>,
): ReadonlySet<string> {
  const reached = new Set<string>();
  const pending: string[] = [];
  const waiting = new Map<string, IndexedAlias[]>();
  const reach = (name: string) => {
    if (reached.has(name)) return;
    reached.add(name);
    pending.push(name);
  };
  for (const name of written) reach(name);
  while (pending.length > 0) {
    const name = pending.pop()!;
    for (const index of lists) {
      keepAll(kept, index.byId.get(name));
      expandAliases(index.aliases.get(name), reached, reach, waiting, kept);
      // A value of a class has its superclass's members (`Sub().configure()`
      // calls `Base.configure()`), so its base is reached too.
      for (const base of index.bases.get(name) ?? []) reach(base);
    }
    releaseWaiting(waiting, name, reach, kept);
  }
  return reached;
}

/** An alias in a type body waited on its owner `name`, which is reached now:
 *  its file is kept and what it stands for is reached. */
function releaseWaiting(
  waiting: Map<string, IndexedAlias[]>,
  name: string,
  reach: (name: string) => void,
  kept: Set<string>,
): void {
  const released = waiting.get(name);
  if (released === undefined) return;
  waiting.delete(name);
  for (const alias of released) {
    kept.add(alias.file);
    for (const stands of alias.of) reach(stands);
  }
}

/** A type the importer declares or extends takes, for each protocol it
 *  conforms to (also through chains of inheritance clauses), the default
 *  implementations of the files extending it (`struct S: P {}` takes `req`
 *  from `extension P`, unnamed). When the importer's own declarations are
 *  unknown, every name it writes may be such a protocol. */
function keepConformanceDefaults(
  lists: readonly ListIndex[],
  declares: SwiftNameFacts['declares'],
  written: ReadonlySet<string>,
  kept: Set<string>,
): void {
  // An importer whose own declarations are unknown may conform to anything
  // it writes.
  const named = new Set<string>(declares === undefined ? written : []);
  for (const names of declares?.supers.values() ?? []) for (const name of names) named.add(name);
  if (named.size === 0) return;
  for (const name of supertypesOf(named, lists)) named.add(name);
  for (const name of named) for (const index of lists) keepAll(kept, index.byExtended.get(name));
}

/** Expand the aliases named like a reached name; one in a type body waits
 *  until its owner is reached. */
function expandAliases(
  aliases: readonly IndexedAlias[] | undefined,
  reached: ReadonlySet<string>,
  reach: (name: string) => void,
  waiting: Map<string, IndexedAlias[]>,
  kept: Set<string>,
): void {
  for (const alias of aliases ?? []) {
    if (alias.owner !== undefined && !reached.has(alias.owner)) {
      pushTo(waiting, alias.owner, alias);
      continue;
    }
    // The file whose alias is followed is kept: the answer read it.
    kept.add(alias.file);
    for (const name of alias.of) reach(name);
  }
}

/** A standard-operator overload counts once its token is used on an operand
 *  of one of its types: a type reached above, a standard type of a literal,
 *  or the declared type of a top-level function or variable reached above. */
function keepOverloads(
  lists: readonly ListIndex[],
  uses: NonNullable<SwiftNameFacts['uses']>,
  reached: ReadonlySet<string>,
  results: ReadonlySet<string>,
  kept: Set<string>,
): void {
  const operands = new Set<string>([...uses.literals, ...results]);
  followOperandAliases(lists, operands, reached, kept);
  // The conversions swiftc applies to an operand: a literal to a conforming
  // module type, and a value to its supertypes and protocols.
  const literalProtocols: string[] = [];
  for (const [protocol, literal] of LITERAL_PROTOCOLS)
    if (uses.literals.has(literal)) literalProtocols.push(protocol);
  for (const type of conformersOf(literalProtocols, lists)) operands.add(type);
  for (const type of supertypesOf([...reached, ...operands], lists)) operands.add(type);
  for (const index of lists) {
    keepOverloadsOn(index, reached, uses.ops, kept);
    keepOverloadsOn(index, operands, uses.ops, kept);
    for (const op of uses.ops) keepAll(kept, index.anyOperand.get(op));
  }
  keepUntypedOverloads(lists, uses.untypedOps, kept);
  keepUntypedMembers(lists, uses.untypedMembers, kept);
}

/** A member (or subscript) applied to a value whose type the facts cannot
 *  tell keeps every file declaring or extending a member of that name
 *  (`visit { $0.run() }` keeps the files declaring `run`), unless each name
 *  that could tell the value is typed by a candidate file (`typesName`), in
 *  which case the value walk follows it. */
function keepUntypedMembers(
  lists: readonly ListIndex[],
  untypedMembers: ReadonlyMap<string, ReadonlySet<string>>,
  kept: Set<string>,
): void {
  for (const [member, names] of untypedMembers) {
    if (names.size > 0 && [...names].every((name) => walksName(lists, name))) continue;
    keepMembers(lists, member, kept);
  }
}

/** Keep the files declaring or extending a member of this name. */
function keepMembers(lists: readonly ListIndex[], member: string, kept: Set<string>): void {
  for (const index of lists) keepAll(kept, index.byMember.get(member));
}

/** Whether the value walk follows a value `name` stands for: a candidate
 *  file types it (`typesName`), by types the walk follows. */
function walksName(lists: readonly ListIndex[], name: string): boolean {
  if (!typesName(lists, name)) return false;
  for (const index of lists)
    for (const types of index.results.get(name) ?? [])
      for (const type of types) if (!walksType(lists, type)) return false;
  return true;
}

/** Whether the value walk follows a value of declared type `type`: a type
 *  a candidate file declares (not an alias, whose right side it does not
 *  read) or a standard one. A generic parameter, an associated type or an
 *  SDK type is none of them. */
function walksType(lists: readonly ListIndex[], type: string): boolean {
  if (STANDARD_TYPES.has(type)) return true;
  if (lists.some((index) => index.aliases.has(type))) return false;
  return lists.some((index) => index.types.has(type) || index.members.has(type));
}

/** Members the standard library gives a value without leaving the module
 *  types the chain went through: an element, the wrapped value, a count.
 *  A chain through one is followed as it is. */
const TRANSPARENT_LINKS: ReadonlySet<string> = new Set([
  'self',
  'subscript',
  'first',
  'last',
  'min',
  'max',
  'count',
  'isEmpty',
  'indices',
  'lazy',
  'values',
  'keys',
  'filter',
  'sorted',
  'reversed',
  'shuffled',
  'prefix',
  'suffix',
  'dropFirst',
  'dropLast',
  'randomElement',
  'unsafelyUnwrapped',
  'description',
]);

/** Whether the value walk cannot follow a link of a chain: the member is
 *  declared by candidate files without a type, or with types it does not
 *  follow; a member no file declares and the standard library does not give
 *  the chain as it is (a closure's or a generic function's result); a link
 *  the syntax does not name (`?`). */
function opaqueLink(lists: readonly ListIndex[], link: string): boolean {
  if (link === '?') return true;
  let declared = false;
  for (const index of lists) {
    const info = index.memberTypes.get(link);
    if (info === undefined) continue;
    declared = true;
    if (info.bare || [...info.types].some((type) => !walksType(lists, type))) return true;
  }
  return (
    !declared && !TRANSPARENT_LINKS.has(link) && !CAPITALIZED.test(link) && !isStatic(lists, link)
  );
}

/** Whether a candidate file declares an enum case or a static member of this
 *  name that no member entry records (`Kind.alpha.label`): a value of its
 *  owner, which the importer spells. */
function isStatic(lists: readonly ListIndex[], name: string): boolean {
  return lists.some((index) => index.byImplicit.has(name));
}

/** A capitalized link of a chain names a type (`Svc.Model.shared`), which
 *  the importer writes. */
const CAPITALIZED = /^[A-Z]/;

/** A member applied through a chain with a link the value walk cannot follow
 *  is applied to a value nothing types: the files declaring or extending a
 *  member of its name stay (`h.runner.run()`, with `runner` inferred). */
function keepOpaqueChains(
  lists: readonly ListIndex[],
  chains: ReadonlyMap<string, ReadonlySet<string>>,
  kept: Set<string>,
): void {
  for (const [member, links] of chains)
    if ([...links].some((link) => opaqueLink(lists, link))) keepMembers(lists, member, kept);
}

/** An implicit `.init(...)` no spelled type tells builds the type its
 *  context gives it. An argument of a function a candidate file declares, or
 *  a member it declares with a type the walk follows, tells it (the walk
 *  reaches those types); any other context may need an initializer the
 *  facts do not index, including the memberwise and default ones nothing
 *  declares, so the importer keeps every file of its candidate lists. */
function keepUntoldInits(
  candidates: readonly ListIndex[],
  lists: readonly ListIndex[],
  contexts: ReadonlySet<string>,
  kept: Set<string>,
): void {
  for (const context of contexts) {
    if (initTold(lists, context)) continue;
    for (const index of candidates) keepAll(kept, index.files);
    return;
  }
}

/** Whether candidate files tell the type of an implicit `.init(...)` in
 *  `context` (`call:f`, `set:m`, `none`). */
function initTold(lists: readonly ListIndex[], context: string): boolean {
  const colon = context.indexOf(':');
  const name = context.slice(colon + 1);
  if (context.startsWith('call:')) return lists.some((index) => index.params.has(name));
  return (
    context.startsWith('set:') &&
    lists.some((index) => index.memberTypes.has(name)) &&
    !opaqueLink(lists, name)
  );
}

/** A token applied to an operand whose type the facts cannot tell keeps
 *  every overload of the token, unless each name that could tell them is
 *  typed by a candidate file (`typesName`). */
function keepUntypedOverloads(
  lists: readonly ListIndex[],
  untypedOps: ReadonlyMap<string, ReadonlySet<string>>,
  kept: Set<string>,
): void {
  for (const [op, names] of untypedOps) {
    if (names.size > 0 && [...names].every((name) => typesName(lists, name))) continue;
    for (const index of lists) keepAll(kept, index.byToken.get(op));
  }
}

/** Whether a candidate file declares `name` with a type: a top-level
 *  function or variable with declared types; for a capitalized name, a type
 *  a candidate file declares or extends (not an extension member); for an
 *  operator's value (`resultOfOperator`), no candidate overload of the token
 *  returns a type none of its operands has. A function whose result is one of
 *  its own generic parameters tells nothing. */
function typesName(lists: readonly ListIndex[], name: string): boolean {
  if (name.startsWith('(')) {
    const token = name.slice(1, -1);
    return !lists.some((i) => i.retypes.has(token));
  }
  // The result of a function that is one of its generic parameters is the
  // type of its argument: it tells nothing.
  const untold = (i: ListIndex) => i.results.get(name)?.some((types) => types.has(UNTOLD_RESULT));
  if (lists.some(untold)) return false;
  const capitalized = /^[A-Z]/.test(name);
  return lists.some((i) => i.results.has(name) || (capitalized && i.types.has(name)));
}

/** A declared type that is an alias (`func make() -> Ints` with
 *  `typealias Ints = [Int]`) is an operand of what the alias stands for,
 *  through chains of aliases; an alias in a type body counts once its owner
 *  is reached or is an operand. The file of each alias followed is kept. */
function followOperandAliases(
  lists: readonly ListIndex[],
  operands: Set<string>,
  reached: ReadonlySet<string>,
  kept: Set<string>,
): void {
  const pending = [...operands];
  const waiting = new Map<string, IndexedAlias[]>();
  const known = (name: string) => reached.has(name) || operands.has(name);
  const expand = (alias: IndexedAlias) => {
    kept.add(alias.file);
    for (const name of alias.of)
      if (!operands.has(name)) {
        operands.add(name);
        pending.push(name);
      }
  };
  while (pending.length > 0) {
    const name = pending.pop()!;
    for (const index of lists)
      for (const alias of index.aliases.get(name) ?? []) {
        if (alias.owner === undefined || known(alias.owner)) expand(alias);
        else pushTo(waiting, alias.owner, alias);
      }
    for (const alias of waiting.get(name) ?? []) expand(alias);
    waiting.delete(name);
  }
}

function addResultTypes(
  results: readonly ReadonlySet<string>[] | undefined,
  into: Set<string>,
): void {
  for (const types of results ?? []) for (const type of types) into.add(type);
}

/** Keep the files of `index` overloading a token in `ops` on an operand
 *  type in `types`. */
function keepOverloadsOn(
  index: ListIndex,
  types: ReadonlySet<string>,
  ops: ReadonlySet<string>,
  kept: Set<string>,
): void {
  for (const type of types)
    for (const [op, files] of index.byOperand.get(type) ?? [])
      if (ops.has(op)) keepAll(kept, files);
}
