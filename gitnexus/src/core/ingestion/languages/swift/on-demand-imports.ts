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
 *   - an extension that adds a conformance, an initializer, a subscript,
 *     `callAsFunction` or a standard-operator overload (or nothing), by
 *     spelling the extended type;
 *   - a type the importer reaches through a top-level `typealias` of another
 *     candidate file: once the alias's file is kept, every candidate file of
 *     the importer (of any of its `import` statements) declaring a type the
 *     alias names at top level is kept too.
 * The answer for a pair depends on the importer and the target, and, through
 * that one alias hop, on the alias's file; nothing else. Each grouped module
 * list is indexed by name once per run and shared by its importers, so an
 * importer costs one lookup per name it uses and list, not one test per
 * candidate file. A target without
 * facts, or whose declarations the facts do not fully model (a parse error
 * that can hide declarations, an unknown declaration form, a failure while
 * gathering), is kept for every importer. Finalized imports, and so name
 * resolution, are unchanged.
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
 *     module that declares a member `name`.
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
 *   - an overload of a standard operator used on a literal or a value of
 *     inferred type, declared at the top level, or declared in a type body;
 *   - an extension subscript without a label, used through a value whose type
 *     the importer never writes;
 *   - names the compiler synthesizes or calls on the importer's behalf: `$x`
 *     and `_x` of a wrapped global, peers of attached macros, result-builder
 *     `build*` statics in an extension;
 *   - a type reached through an alias the one hop does not follow: an alias
 *     of an alias in yet another file; a `typealias` declared inside a type
 *     body or an extension (`struct Svc { typealias Model = User }` used as
 *     `Svc.Model.shared`); an alias in a file whose declarations are unknown;
 *     an alias to a type nested in an extension in another file
 *     (`typealias Bar = Outer.Inner`, `Inner` declared in `extension Outer`);
 *     and the extension files of the aliased type (`Bar(x: 1)` with
 *     `init(x:)` declared in `extension Foo`);
 *   - a name the importer writes only inside a parse error the grammar keeps
 *     as structure (bare words left as error leaves are recorded);
 *   - the same name spelled in different Unicode normal forms (NFC/NFD).
 */

import type { ImportEdge, ParsedFile } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { onDemandTargetLists } from '../../scope-resolution/graph-bridge/on-demand-targets.js';
import { readSwiftNameFacts, type SwiftNameFacts } from './name-facts.js';

/** The edge kind of `import X`; `import struct X.Y` is `named` and always kept. */
export const SWIFT_ON_DEMAND_IMPORT_KINDS: readonly ImportEdge['kind'][] = ['namespace'];
const KINDS: ReadonlySet<ImportEdge['kind']> = new Set(SWIFT_ON_DEMAND_IMPORT_KINDS);

function meets(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const name of small) if (large.has(name)) return true;
  return false;
}

/** Does a file with `uses` reach anything a file with `declares` declares?
 *  The rule the list index below answers for many files at once. */
export function swiftReaches(
  uses: NonNullable<SwiftNameFacts['uses']>,
  declares: NonNullable<SwiftNameFacts['declares']>,
): boolean {
  return (
    meets(declares.top, uses.ids) ||
    meets(declares.extTypes, uses.ids) ||
    meets(declares.ext, uses.ids) ||
    meets(declares.statics, uses.implicit) ||
    meets(declares.ops, uses.ops)
  );
}

type FilesByName = Map<string, string[]>;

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
  /** Top-level names only, for the alias hop. */
  readonly byTop: FilesByName;
  /** The names each alias file's top-level `typealias`es stand for. */
  readonly aliasOf: ReadonlyMap<string, ReadonlySet<string>>;
}

function addAll(index: FilesByName, names: ReadonlySet<string>, file: string): void {
  for (const name of names) {
    const files = index.get(name);
    if (files === undefined) index.set(name, [file]);
    else if (files[files.length - 1] !== file) files.push(file);
  }
}

function indexList(
  list: readonly string[],
  declaresOf: (file: string) => SwiftNameFacts['declares'],
): ListIndex {
  const unknown: string[] = [];
  const byId: FilesByName = new Map();
  const byImplicit: FilesByName = new Map();
  const byOp: FilesByName = new Map();
  const byTop: FilesByName = new Map();
  const aliasOf = new Map<string, ReadonlySet<string>>();
  for (const file of new Set(list)) {
    const declares = declaresOf(file);
    if (declares === undefined) {
      unknown.push(file);
      continue;
    }
    addAll(byId, declares.top, file);
    addAll(byId, declares.extTypes, file);
    addAll(byId, declares.ext, file);
    addAll(byImplicit, declares.statics, file);
    addAll(byOp, declares.ops, file);
    addAll(byTop, declares.top, file);
    if (declares.aliasOf.size > 0) aliasOf.set(file, declares.aliasOf);
  }
  return { unknown, byId, byImplicit, byOp, byTop, aliasOf };
}

// A grouped list is the same array for every importer of a module: index it
// once per run (one `indexes` per run), and only while that run is alive.
const listIndexes = new WeakMap<object, WeakMap<readonly string[], ListIndex>>();

function keepAll(kept: Set<string>, files: readonly string[] | undefined): void {
  if (files !== undefined) for (const file of files) kept.add(file);
}

function lookUp(kept: Set<string>, index: FilesByName, names: ReadonlySet<string>): void {
  for (const name of names) keepAll(kept, index.get(name));
}

/** `ScopeResolver.onDemandImportTargets` for Swift. Undefined (keep every
 * edge) when the importer carries no usable name facts. The cost per
 * importer is one lookup per name it uses and candidate list, not one test
 * per candidate file. */
export function swiftOnDemandImportTargets(
  parsed: ParsedFile,
  indexes: ScopeResolutionIndexes,
  parsedFileOf: (filePath: string) => ParsedFile | undefined,
): ReadonlySet<string> | undefined {
  const uses = readSwiftNameFacts(parsed)?.uses;
  if (uses === undefined) return undefined;
  let byList = listIndexes.get(indexes);
  if (byList === undefined) listIndexes.set(indexes, (byList = new WeakMap()));
  const declaresOf = (file: string) => {
    const target = parsedFileOf(file);
    return target === undefined ? undefined : readSwiftNameFacts(target)?.declares;
  };
  const lists = onDemandTargetLists(parsed, indexes, KINDS).map((list) => {
    let index = byList.get(list);
    if (index === undefined) byList.set(list, (index = indexList(list, declaresOf)));
    return index;
  });
  const kept = new Set<string>();
  for (const index of lists) {
    keepAll(kept, index.unknown);
    lookUp(kept, index.byId, uses.ids);
    lookUp(kept, index.byImplicit, uses.implicit);
    lookUp(kept, index.byOp, uses.ops);
  }
  // One alias hop: a kept file's `typealias Bar = Foo` also keeps the
  // candidate files that declare `Foo` at top level, in any of the
  // importer's lists. Files kept this way are not followed again.
  const extra = new Set<string>();
  for (const file of kept)
    for (const aliased of lists) {
      const names = aliased.aliasOf.get(file);
      if (names !== undefined) for (const index of lists) lookUp(extra, index.byTop, names);
    }
  for (const file of extra) kept.add(file);
  return kept;
}
