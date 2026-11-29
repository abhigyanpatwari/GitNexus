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
 *   - a static member or enum case of a type body, by an implicit member
 *     (`.primary`, `case .large:`, `if case .large = size`, `.true`);
 *   - a custom operator, by using its token;
 *   - an overload of a standard operator (top level, in a type body or in an
 *     extension), by using its token on an operand of one of its types: a
 *     type the importer reaches by name or through an alias, the standard
 *     type of a literal it writes, or the declared type of a top-level
 *     function or variable it reaches (`makeVec() + makeVec()`). An operand
 *     `M?`, `[M]`, `Set<M>` or `[K: M]` is an `M` (or `K`) operand: the
 *     standard wrappers never count, since every importer has them. A key
 *     path counts by its root and value types, or, for a comparison generic
 *     over both (`KeyPath<Root, V>`), by a key-path literal the importer
 *     writes;
 *   - an extension that adds a conformance, an initializer, a subscript,
 *     `callAsFunction` or a standard-operator overload (or nothing), by
 *     spelling the extended type;
 *   - what a `typealias` of a candidate file stands for, once the importer
 *     writes the alias's name: the names on the alias's right count as
 *     written by the importer, through chains of aliases in any of its
 *     candidate files, of any of its `import` statements. That reaches the
 *     aliased type's file, a type nested in an extension, and the extension
 *     files of the aliased type. An alias in a type body, a protocol body or
 *     an extension counts once the importer also reaches that type (the
 *     extended type, for an extension); an alias in a file whose
 *     declarations are unknown counts by its name alone.
 * The answer for a pair depends on the importer, the target, the alias files
 * the importer reaches, and the files of the top-level functions and
 * variables whose declared types it reaches; it keeps all of those, and
 * nothing else decides. A target without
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
 *     token for that type.
 * Known drops (the edge is dropped while resolution still sees the file); a
 * CALLS or ACCESSES edge into the file remains only where noted:
 *   - a type-body instance member reached through a value of an inferred type
 *     (`let t = make(); t.run()`; CALLS/ACCESSES remain);
 *   - a superclass member reached through a subclass (`Sub().configure()`;
 *     CALLS/ACCESSES into the superclass file often remain, with no IMPORTS
 *     pair);
 *   - a protocol-extension default the importer never names, taken through a
 *     conformance (IMPLEMENTS to the protocol remains);
 *   - an implicit `.init(...)` of an inferred type;
 *   - an overload of a standard operator whose operands the importer has
 *     only through inference the facts do not follow: a member's or a
 *     closure's result (`Factory().make() + Factory().make()`), or a
 *     literal of a module type that conforms to an `ExpressibleBy…Literal`
 *     protocol and that the importer never names;
 *   - an overload of a standard operator whose operands are generic or
 *     protocol-typed (`func == <T: Shape>(l: T, r: T)`, `extension Shape {
 *     static func < (l: Self, r: Self) }`), used on values of a conforming
 *     type: a generic parameter is no operand type, and the protocol is
 *     reached only by an importer that names it;
 *   - an extension subscript without a label, used through a value whose type
 *     the importer never writes;
 *   - names the compiler synthesizes or calls on the importer's behalf: `$x`
 *     and `_x` of a wrapped global, peers of attached macros, result-builder
 *     `build*` statics in an extension;
 *   - a type reached through an alias declared in the importer's own module
 *     rather than in an imported one (the alias's file keeps its own edge to
 *     the type, and shares a module with the importer), in a file whose
 *     gathering failed, or written over several lines inside a parse error
 *     (only the first line of its right side is read);
 *   - a name the importer writes only inside a parse error the grammar keeps
 *     as structure (bare words left as error leaves are recorded);
 *   - the same name spelled in different Unicode normal forms (NFC/NFD).
 */

import type { ImportEdge, ParsedFile } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { onDemandTargetLists } from '../../scope-resolution/graph-bridge/on-demand-targets.js';
import { readSwiftNameFacts, type SwiftAlias, type SwiftNameFacts } from './name-facts.js';
import { swiftSharedModuleAnswer } from './import-target.js';

/** The edge kind of `import X`; `import struct X.Y` is `named` and always kept. */
export const SWIFT_ON_DEMAND_IMPORT_KINDS: readonly ImportEdge['kind'][] = ['namespace'];
const KINDS: ReadonlySet<ImportEdge['kind']> = new Set(SWIFT_ON_DEMAND_IMPORT_KINDS);

function meets(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const name of small) if (large.has(name)) return true;
  return false;
}

/** Does a file with `uses` reach anything a file with `declares` declares,
 *  by the names it writes itself? `swiftOnDemandImportTargets` answers the
 *  same rule for many files at once, and adds what aliases stand for and the
 *  declared types of the functions and variables the importer reaches. */
export function swiftReaches(
  uses: NonNullable<SwiftNameFacts['uses']>,
  declares: NonNullable<SwiftNameFacts['declares']>,
): boolean {
  return (
    meets(declares.top, uses.ids) ||
    meets(declares.extTypes, uses.ids) ||
    meets(declares.ext, uses.ids) ||
    meets(declares.statics, uses.implicit) ||
    meets(declares.ops, uses.ops) ||
    overloadReached(declares.stdOps, uses, uses.ids)
  );
}

/** A standard-operator overload is reached by an importer that uses its token
 *  on an operand of one of its types (a parameter type, or the type that
 *  declares it): a type the importer reaches by name, or a standard type one
 *  of its literals can have. */
function overloadReached(
  stdOps: ReadonlyMap<string, ReadonlySet<string>>,
  uses: NonNullable<SwiftNameFacts['uses']>,
  reached: ReadonlySet<string>,
): boolean {
  for (const [op, types] of stdOps)
    if (uses.ops.has(op) && (meets(types, reached) || meets(types, uses.literals))) return true;
  return false;
}

/** Files by name; a name most files share with no other file is stored as
 *  the file itself, which keeps an index of a large module small. */
type Files = string | string[];
type FilesByName = Map<string, Files>;

/** One candidate list, indexed by the names that reach its files. */
interface ListIndex {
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
  /** Declared types of top-level functions and variables, by name. */
  readonly results: Map<string, ReadonlySet<string>[]>;
  /** The aliases of the list's files, by alias name. */
  readonly aliases: ReadonlyMap<string, readonly SwiftAlias[]>;
}

function addFile(index: FilesByName, name: string, file: string): void {
  const files = index.get(name);
  if (files === undefined) index.set(name, file);
  else if (typeof files === 'string') {
    if (files !== file) index.set(name, [files, file]);
  } else if (files[files.length - 1] !== file) files.push(file);
}

function addAll(index: FilesByName, names: ReadonlySet<string>, file: string): void {
  for (const name of names) addFile(index, name, file);
}

function indexList(
  list: readonly string[],
  factsOf: (file: string) => SwiftNameFacts | undefined,
): ListIndex {
  const unknown: string[] = [];
  const byId: FilesByName = new Map();
  const byImplicit: FilesByName = new Map();
  const byOp: FilesByName = new Map();
  const byOperand = new Map<string, FilesByName>();
  const results = new Map<string, ReadonlySet<string>[]>();
  const aliases = new Map<string, SwiftAlias[]>();
  for (const file of new Set(list)) {
    const facts = factsOf(file);
    for (const alias of facts?.aliases ?? []) {
      const named = aliases.get(alias.name);
      if (named === undefined) aliases.set(alias.name, [alias]);
      else named.push(alias);
    }
    const declares = facts?.declares;
    if (declares === undefined) {
      unknown.push(file);
      continue;
    }
    addAll(byId, declares.top, file);
    addAll(byId, declares.extTypes, file);
    addAll(byId, declares.ext, file);
    addAll(byImplicit, declares.statics, file);
    addAll(byOp, declares.ops, file);
    for (const [name, types] of declares.results) {
      const known = results.get(name);
      if (known === undefined) results.set(name, [types]);
      else known.push(types);
    }
    for (const [op, types] of declares.stdOps) {
      for (const type of types) {
        let byToken = byOperand.get(type);
        if (byToken === undefined) byOperand.set(type, (byToken = new Map()));
        addFile(byToken, op, file);
      }
    }
  }
  return { unknown, byId, byImplicit, byOp, byOperand, results, aliases };
}

/** Per run (one `indexes` per run, so an index lives only while its run
 *  does): the indexes kept for reuse, and the lists seen once. */
interface RunIndexes {
  readonly byList: WeakMap<readonly string[], ListIndex>;
  readonly seen: WeakSet<readonly string[]>;
}
const runIndexes = new WeakMap<object, RunIndexes>();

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
  const index = indexList(key, factsOf);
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
): ReadonlySet<string> | undefined {
  const uses = readSwiftNameFacts(parsed)?.uses;
  if (uses === undefined) return undefined;
  let run = runIndexes.get(indexes);
  if (run === undefined)
    runIndexes.set(indexes, (run = { byList: new WeakMap(), seen: new WeakSet() }));
  const factsOf = (file: string) => {
    const target = parsedFileOf(file);
    return target === undefined ? undefined : readSwiftNameFacts(target);
  };
  const lists = [
    ...new Set(
      onDemandTargetLists(parsed, indexes, KINDS).map((list) => indexFor(run, list, factsOf)),
    ),
  ];
  const kept = new Set<string>();
  for (const index of lists) {
    keepAll(kept, index.unknown);
    for (const name of uses.implicit) keepAll(kept, index.byImplicit.get(name));
    for (const op of uses.ops) keepAll(kept, index.byOp.get(op));
  }
  // Every name the importer writes, and every name an alias it reaches stands
  // for. An alias in a type body stands for its right side only once its
  // owner is reached too; until then it waits on the owner's name.
  const reached = new Set<string>();
  const pending: string[] = [];
  const waiting = new Map<string, (readonly string[])[]>();
  const reach = (name: string) => {
    if (reached.has(name)) return;
    reached.add(name);
    pending.push(name);
  };
  for (const name of uses.ids) reach(name);
  while (pending.length > 0) {
    const name = pending.pop()!;
    for (const index of lists) {
      keepAll(kept, index.byId.get(name));
      for (const alias of index.aliases.get(name) ?? []) {
        if (alias.owner === undefined || reached.has(alias.owner)) alias.of.forEach(reach);
        else {
          const queued = waiting.get(alias.owner);
          if (queued === undefined) waiting.set(alias.owner, [alias.of]);
          else queued.push(alias.of);
        }
      }
    }
    const released = waiting.get(name);
    if (released !== undefined) {
      waiting.delete(name);
      for (const of of released) of.forEach(reach);
    }
  }
  // A standard-operator overload counts once its token is used on an operand
  // of one of its types: a type reached above, a standard type of a literal,
  // or the declared type of a top-level function or variable reached above.
  const operands = new Set<string>(uses.literals);
  for (const name of reached)
    for (const index of lists)
      for (const types of index.results.get(name) ?? []) for (const t of types) operands.add(t);
  for (const index of lists)
    for (const names of [reached, operands])
      for (const name of names)
        for (const [op, files] of index.byOperand.get(name) ?? [])
          if (uses.ops.has(op)) keepAll(kept, files);
  // An importer answered from its module's shared index never targets itself.
  kept.delete(parsed.filePath);
  return kept;
}
