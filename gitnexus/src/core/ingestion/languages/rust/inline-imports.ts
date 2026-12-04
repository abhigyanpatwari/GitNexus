import type { ImportItem, ParsedImport, SymbolDefinition } from 'gitnexus-shared';
import { canonicalRustIdent } from './visibility.js';

export interface RustImportModule {
  readonly file: string;
  readonly module: string;
}

/** A module's own declarations and `use` statements, keyed by local name. */
export interface RustModuleItems {
  readonly own: ReadonlyMap<string, readonly SymbolDefinition[]>;
  readonly named: ReadonlyMap<string, readonly ParsedImport[]>;
  readonly globs: readonly ParsedImport[];
}

export interface RustInlineLookup {
  readonly items: (module: RustImportModule) => RustModuleItems | undefined;
  readonly targets: (module: RustImportModule, source: ParsedImport) => readonly RustImportModule[];
  readonly restrictionKey: (file: string, visibility: string) => string;
  readonly namespaces: (def: SymbolDefinition, module: RustImportModule) => readonly string[];
  readonly visible: (item: ImportItem, module: RustImportModule, source?: ParsedImport) => boolean;
}

const moduleKey = (at: RustImportModule) => `${at.file}\0${at.module}`;

type Lookup = { readonly items: readonly ImportItem[]; readonly complete: boolean };
type Query = { readonly at: RustImportModule; readonly name: string };
type Dependencies = Generator<Query, Lookup, Lookup>;
const queryKey = (at: RustImportModule, name: string) => `${moduleKey(at)}\0${name}`;
const EMPTY: Lookup = { items: [], complete: true };
const INCOMPLETE: Lookup = { items: [], complete: false };

/** The shared closure indexes file modules. Inline module imports retain each
 * declaration and every visibility hop until their final viewer is known. */
export class RustInlineImports {
  private readonly names = new Map<string, ReadonlySet<string>>();
  private readonly cache = new Map<string, Lookup>();

  constructor(private readonly lookup: RustInlineLookup) {}

  private namesOf(at: RustImportModule): ReadonlySet<string> {
    const key = moduleKey(at);
    const cached = this.names.get(key);
    if (cached) return cached;
    const names = new Set<string>();
    const seen = new Set<string>();
    const pending = [at];
    while (pending.length > 0) {
      const module = pending.pop()!;
      if (seen.has(moduleKey(module))) continue;
      seen.add(moduleKey(module));
      const items = this.lookup.items(module);
      if (items === undefined) continue;
      for (const name of items.own.keys()) names.add(name);
      for (const name of items.named.keys()) names.add(name);
      for (const glob of items.globs) pending.push(...this.lookup.targets(module, glob));
    }
    this.names.set(key, names);
    return names;
  }

  wildcard(at: RustImportModule): ReadonlyMap<string, readonly ImportItem[]> {
    const result = new Map<string, readonly ImportItem[]>();
    for (const name of this.namesOf(at)) {
      const items = this.named(at, name);
      if (items.length) result.set(name, items);
    }
    return result;
  }

  named(at: RustImportModule, name: string): readonly ImportItem[] {
    const key = queryKey(at, name);
    const known = this.cache.get(key);
    if (known) return known.items;
    const pending = [{ key, dependencies: this.resolve(at, name) }];
    const active = new Set([key]);
    let answer = EMPTY;
    while (pending.length > 0) {
      const frame = pending.at(-1)!;
      const step = frame.dependencies.next(answer);
      if (step.done === true) {
        answer = step.value;
        // A back edge can depend on another branch still in progress.
        if (answer.complete) this.cache.set(frame.key, answer);
        active.delete(frame.key);
        pending.pop();
        continue;
      }
      const next = step.value;
      const child = queryKey(next.at, next.name);
      const result = this.cache.get(child);
      if (result !== undefined || active.has(child)) {
        answer = result ?? INCOMPLETE;
        continue;
      }
      active.add(child);
      pending.push({ key: child, dependencies: this.resolve(next.at, next.name) });
    }
    return answer.items;
  }

  /** A lookup yields each imported name and resumes with that dependency's result.
   * The explicit stack in named() holds the frames for long valid import chains. */
  private *resolve(at: RustImportModule, name: string): Dependencies {
    const module = this.lookup.items(at);
    if (module === undefined) return EMPTY;
    const local = (module.own.get(name) ?? []).map((def) => ({ def }));
    const explicit = yield* this.follow(at, name, module.named.get(name) ?? []);
    const globs = yield* this.follow(at, name, module.globs);
    const items = this.select(at, [...local, ...explicit.items], globs.items);
    return { items, complete: explicit.complete && globs.complete };
  }

  private restricted(item: ImportItem, at: RustImportModule, source: ParsedImport): ImportItem {
    const visibility = source.restrictedVisibility;
    if (visibility === undefined) return item;
    const key = this.lookup.restrictionKey(at.file, visibility);
    const rules = item.restrictions ?? [];
    if (rules.some((r) => this.lookup.restrictionKey(r.filePath, r.visibility) === key))
      return item;
    return { ...item, restrictions: [...rules, { filePath: at.file, visibility }] };
  }

  private *follow(
    at: RustImportModule,
    name: string,
    imports: readonly ParsedImport[],
  ): Dependencies {
    const result: ImportItem[] = [];
    let complete = true;
    for (const source of imports) {
      const remote = 'importedName' in source ? canonicalRustIdent(source.importedName) : name;
      for (const target of this.lookup.targets(at, source)) {
        const found = yield { at: target, name: remote };
        complete &&= found.complete;
        for (const item of found.items) {
          if (this.lookup.visible(item, at, source)) result.push(this.restricted(item, at, source));
        }
      }
    }
    return { items: result, complete };
  }

  private namespaces(item: ImportItem, at: RustImportModule): readonly string[] {
    const visible = this.lookup.namespaces(item.def, at);
    return item.namespaces === undefined
      ? visible
      : visible.filter((ns) => item.namespaces!.includes(ns));
  }

  private select(
    at: RustImportModule,
    own: readonly ImportItem[],
    globs: readonly ImportItem[],
  ): ImportItem[] {
    const occupied = new Set(own.flatMap((item) => this.namespaces(item, at)));
    const owners = new Map<string, Set<string>>();
    for (const item of globs) {
      for (const ns of this.namespaces(item, at)) {
        let ids = owners.get(ns);
        if (ids === undefined) {
          ids = new Set();
          owners.set(ns, ids);
        }
        ids.add(item.def.nodeId);
      }
    }
    const result = [...own];
    for (const item of globs) {
      const available = this.namespaces(item, at);
      const free = available.filter((ns) => !occupied.has(ns) && owners.get(ns)?.size === 1);
      if (free.length > 0)
        result.push(free.length === available.length ? item : { ...item, namespaces: free });
    }
    // Equivalent diamonds should occupy one slot regardless of path count.
    const unique = new Map<string, ImportItem>();
    for (const item of result) {
      const rules = (item.restrictions ?? [])
        .map((r) => this.lookup.restrictionKey(r.filePath, r.visibility))
        .sort();
      unique.set(JSON.stringify([item.def.nodeId, item.namespaces, rules]), item);
    }
    return [...unique.values()];
  }
}
