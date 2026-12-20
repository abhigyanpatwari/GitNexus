/**
 * NestJS routes a controller inherits from a base class in ANOTHER file.
 *
 * `nest.ts` reads one file at a time. It emits a controller's own routes and
 * those of the base classes declared beside it, and stops where the `extends`
 * chain leaves the file. The shared `CrudController` that a dozen controllers
 * extend lives in a file of its own, so that stop is the common case, and each
 * of those controllers reaches the graph with only the routes it adds.
 *
 * What a file can say on its own is recorded as {@link NestInheritanceFacts}:
 * its classes, and each controller left open at an imported base. This module
 * joins them once every file has been read, following the chain the way Nest
 * does at runtime (`MetadataScanner.getAllMethodNames`): from the controller
 * up, keeping the first declaration of each handler name.
 *
 * An import is followed only when it resolves to ONE file and that file
 * exports ONE class under the imported name, directly or through `export …
 * from` barrels. Anything else — a package outside the repository, a namespace
 * import, two candidates — ends the chain: the routes above it stay missing,
 * which is recoverable, where routes taken from the wrong class are not.
 *
 * An inherited route belongs to the CONTROLLER's file, not to the file that
 * declares the handler. An incremental write replaces the rows of the files
 * that changed and of the files that import them; the controller imports its
 * base class, so its rows are rewritten when either file changes. Rows hung on
 * the base file would outlive a controller that stops extending it. The handler
 * is still the base method: `handlerFilePath` tells the name lookup which file
 * declares it, and `handlerRange` which declaration of that file it is, since
 * another class there may use the same method name.
 */

import type { Range } from 'gitnexus-shared';
import { prototypePropertyKey } from '../utils/ecmascript-literals.js';
import type { ExtractedDecoratorRoute } from '../workers/parse-worker.js';
import type {
  NestApplicationFacts,
  NestDecoratorRoute,
  NestModuleFacts,
  NestVersions,
} from './nest-global-prefix.js';
import { indexNestStarChains } from './nest-star-chains.js';
import { normalizeExtractedRoutePath } from './route-path.js';

/** The class a declaration extends: one of the same file, or an imported one. */
export type NestBaseRef =
  | { readonly local: string }
  | { readonly source: string; readonly name: string };

/** A route a class declares on an instance method, before any controller prefix. */
export interface NestInheritableRoute {
  readonly handlerName: string;
  /** Runtime key for a literal whose decoded name itself looks like source spelling. */
  readonly prototypeKey?: string;
  /** Range of the handler's declaration, the one the symbol table records for the method. */
  readonly handlerRange: Range;
  readonly httpMethod: string;
  readonly decoratorName: string;
  readonly routePath: string;
  /** The handler's `@Version()` travels with it to each inheriting controller. */
  readonly versions?: NestVersions;
}

/**
 * A top-level class that declares routes, extends another class, or is a
 * `@Module()`.
 */
export interface NestClassFacts {
  /** Absent for `export default class { … }`, which only its export reaches. */
  readonly name?: string;
  /** Names the module exports it under; `default` for a default export. */
  readonly exportedAs: readonly string[];
  /** A class expression bound directly to a module-level const; its name is a lexical binding. */
  readonly constExpression?: boolean;
  /** `export default Base` snapshots Base into a new module binding, unlike `export {Base as default}`. */
  readonly defaultExpression?: true;
  readonly base?: NestBaseRef;
  /**
   * Method and accessor names on its prototype, which hide a base handler of
   * the same name. `null` when a computed key makes the list unknowable.
   */
  readonly names: readonly string[] | null;
  readonly routes: readonly NestInheritableRoute[];
  /**
   * The prefixes of a `@Controller()` class, one per mount path, as its routes
   * carry them. With the file, each ties a route back to the class that mounts
   * it.
   */
  readonly controllerPrefixes?: readonly string[];
  /** The `version` option of that `@Controller()`, for URI versioning. */
  readonly controllerVersions?: NestVersions;
  /** What a `@Module()` class lists; see `nest-global-prefix.ts`. */
  readonly module?: NestModuleFacts;
}

/** Keep distinct version declarations until the application supplies the served URLs. */
export function nestRouteClaim(method: string, url: string, versions?: NestVersions): string {
  return versions === undefined ? `${method} ${url}` : JSON.stringify([method, url, versions]);
}

/** A controller whose chain of same-file base classes ends at an import. */
export interface NestOpenController {
  readonly prefix: string;
  /** The unresolved extends reference is nested and could shadow a module-level const. */
  readonly nested?: boolean;
  /** Line of the class name, 1-based. */
  readonly lineNumber: number;
  /** Names declared by the controller and the same-file classes already walked. */
  readonly redeclared: readonly string[];
  /** Claims of the routes its own file already emits, including any explicit versions. */
  readonly claimed: readonly string[];
  readonly base: { readonly source: string; readonly name: string };
}

/** What one file contributes. Plain data: it crosses the worker and cache boundary. */
export interface NestInheritanceFacts {
  readonly classes: readonly NestClassFacts[];
  readonly controllers: readonly NestOpenController[];
  /** `export { imported as name } from 'source'`. */
  readonly reexports: readonly {
    readonly name: string;
    readonly source: string;
    readonly imported: string;
  }[];
  /** Sources of `export * from 'source'`. */
  readonly starExports: readonly string[];
  /** Local runtime exports that take precedence over this file's star exports. */
  readonly explicitValueExports?: readonly string[];
  /** The `NestFactory.create()` calls of the file; see `nest-global-prefix.ts`. */
  readonly applications?: readonly NestApplicationFacts[];
}

interface ResolvedClass {
  readonly filePath: string;
  readonly facts: NestClassFacts;
}

interface ExportBinding {
  readonly declaration: ResolvedClass;
}

type ExportResult = ExportBinding | null | undefined;
type NamedExport = NestInheritanceFacts['reexports'][number];
type InheritedRoute = NestDecoratorRoute &
  NestInheritableRoute & {
    readonly handlerFilePath: string;
    readonly url: string;
    readonly controllerOrder: number;
    readonly methodPriority: number;
  };

/** The fields that distinguish the transported handler declaration at one mount. */
function originKey(row: InheritedRoute): string {
  const range = row.handlerRange;
  return JSON.stringify([
    row.filePath,
    row.lineNumber,
    row.prefix ?? '',
    row.handlerFilePath,
    row.httpMethod,
    row.routePath,
    row.decoratorName,
    row.handlerName,
    range.startLine,
    range.startCol,
    range.endLine,
    range.endCol,
  ]);
}

function putUnique<T>(map: Map<string, T | null>, name: string, value: T): void {
  map.set(name, map.has(name) ? null : value);
}

function indexClasses(filePath: string, facts: NestInheritanceFacts) {
  const locals = new Map<string, ResolvedClass>();
  const exports = new Map<string, ExportBinding | null>();
  const named = new Map<string, NamedExport | null>();
  for (const cls of facts.classes) {
    const resolved = { filePath, facts: cls };
    if (cls.name !== undefined && !locals.has(cls.name)) locals.set(cls.name, resolved);
    const binding = { declaration: resolved };
    // A snapshot default is a different ESM binding even if it has the same class value.
    const defaultBinding = cls.defaultExpression ? { declaration: resolved } : binding;
    for (const name of cls.exportedAs) {
      const exported = name === 'default' ? defaultBinding : binding;
      if (exports.get(name) !== exported) putUnique(exports, name, exported);
    }
  }
  for (const entry of facts.reexports) putUnique(named, entry.name, entry);
  const explicit = new Set(facts.explicitValueExports);
  return {
    locals,
    exports,
    named,
    explicit,
    stars: facts.starExports,
    boundNames: new Set([...exports.keys(), ...named.keys(), ...explicit]),
  };
}

type Unique<T> = T | null | undefined;

interface Query<T> {
  value: Unique<T>;
  readonly dependents: Query<T>[];
}

function combine<T>(left: Unique<T>, right: Unique<T>): Unique<T> {
  if (right === undefined || left === right) return left;
  return left === undefined ? right : null;
}

/** Solve a re-export subgraph iteratively, including cycles with exits. Values
 * progress from absent to one declaration to ambiguous, so each edge sends at
 * most two updates. Only then are the results independent of the entry point.
 */
function uniqueReachable<T>(
  cache: Map<string, Unique<T>>,
  key: string,
  expand: (key: string, follow: (dependency: string) => void) => Unique<T>,
): Unique<T> {
  if (cache.has(key)) return cache.get(key);
  const requests = new Map<string, Query<T>>();
  const request = (id: string) => {
    let query = requests.get(id);
    if (!query) {
      query = { dependents: [], value: undefined };
      requests.set(id, query);
    }
    return query;
  };
  request(key);
  // Map iteration visits requests discovered while expanding an earlier one.
  for (const [id, query] of requests) {
    const direct = expand(id, (dependency) => {
      if (cache.has(dependency)) query.value = combine(query.value, cache.get(dependency));
      else request(dependency).dependents.push(query);
    });
    query.value = combine(query.value, direct);
  }
  const changed = [...requests.values()].filter((query) => query.value !== undefined);
  for (const query of changed) {
    for (const dependent of query.dependents) {
      const value = combine(dependent.value, query.value);
      if (value === dependent.value) continue;
      dependent.value = value;
      changed.push(dependent);
    }
  }
  for (const [id, query] of requests) cache.set(id, query.value);
  return cache.get(key);
}

interface NameSearch {
  reached: Set<string>;
  pending: string[];
  file: number;
  edge: number;
}

/**
 * Follows a class reference to its one declaration, through imports and
 * `export … from` barrels. Every pass that joins NestJS facts shares one
 * instance, so a barrel is indexed once for all of them.
 */
export class NestClassLookup {
  private readonly indexes = new Map<string, ReturnType<typeof indexClasses>>();
  private readonly targets = new Map<string, string | undefined>();
  private readonly exports = new Map<string, ExportResult>();
  private readonly forwarded = new Map<string, Unique<string>>();
  private firstBarrelName?: string;
  private starChains?: Map<string, readonly string[]>;
  private readonly stars = new Map<string, { byName: Map<string, string[]>; barrels: string[] }>();

  private reverse?: { sources: Map<string, string[]>; importers: Map<string, string[]> };
  private readonly searches = new Map<string, NameSearch>();

  /** Explicit bindings (including aliases and unknown values) are the only
   * origins of a name forwarded by stars. A bounded reverse search alongside
   * forward resolution rules out unrelated names without walking every barrel. */
  private possibleStarSource(file: string, name: string) {
    if (!this.reverse) this.reverse = this.reverseStars();
    let search = this.searches.get(name);
    if (!search) {
      const sources = this.reverse.sources.get(name) ?? [];
      search = { reached: new Set(sources), pending: [...sources], file: 0, edge: 0 };
      this.searches.set(name, search);
    }
    if (search.reached.has(file)) return true;
    if (search.file >= search.pending.length) return false;
    const incoming = this.reverse.importers.get(search.pending[search.file]);
    if (!incoming || search.edge >= incoming.length) {
      search.file++;
      search.edge = 0;
    } else {
      const next = incoming[search.edge++];
      if (!search.reached.has(next)) {
        search.reached.add(next);
        search.pending.push(next);
      }
    }
    // Until the reverse search is exhausted, keep the ordinary forward proof.
    return search.file < search.pending.length || search.reached.has(file);
  }

  private reverseStars() {
    const sources = new Map<string, string[]>();
    const importers = new Map<string, string[]>();
    for (const [file, facts] of this.files) {
      this.addLeafNames(sources, file, this.index(file));
      for (const source of facts.starExports) {
        const target = this.target(file, source);
        if (target === undefined) continue;
        const incoming = importers.get(target);
        if (incoming) incoming.push(file);
        else importers.set(target, [file]);
      }
    }
    return { sources, importers };
  }

  constructor(
    private readonly files: ReadonlyMap<string, NestInheritanceFacts>,
    private readonly resolve: (file: string, source: string) => readonly string[],
  ) {}

  private index(file: string) {
    const facts = this.files.get(file);
    if (!facts) return undefined;
    let index = this.indexes.get(file);
    if (!index) {
      index = indexClasses(file, facts);
      this.indexes.set(file, index);
    }
    return index;
  }

  private target(file: string, source: string) {
    const key = file + '\0' + source;
    if (!this.targets.has(key)) {
      const hits = this.resolve(file, source);
      this.targets.set(key, hits.length === 1 ? hits[0] : undefined);
    }
    return this.targets.get(key);
  }

  /** Different imported names can share a whole diamond or cycle of plain
   * barrels that point to one module. Find that module once for every name. */
  private anchor(file: string, name: string): string | undefined {
    if (name === 'default') return file;
    if (this.files.get(file)?.starExports.length) {
      this.firstBarrelName ??= name;
      if (this.firstBarrelName !== name) {
        this.starChains ??= indexNestStarChains(
          this.files,
          (from, source) => this.target(from, source),
          (id) => this.index(id).boundNames,
        );
      }
      const key = file + '\0' + name;
      const sources = this.starChains?.get(key);
      if (sources !== undefined) return sources.length < 2 ? sources[0] : file;
    }
    const target = uniqueReachable(this.forwarded, file, (id, follow) => {
      const index = this.index(id);
      if (!index) return undefined;
      if (index.exports.size || index.named.size || index.explicit.size) return id;
      for (const source of index.stars) {
        const next = this.target(id, source);
        if (next !== undefined) follow(next);
      }
      return undefined;
    });
    // A graph without any binding has no anchor. An ambiguous graph must resolve by name.
    if (target === undefined) return undefined;
    return target ?? file;
  }

  private addLeafNames(
    byName: Map<string, string[]>,
    target: string,
    index: ReturnType<typeof indexClasses>,
  ) {
    for (const name of index.boundNames) {
      const files = byName.get(name);
      if (files) files.push(target);
      else byName.set(name, [target]);
    }
  }

  /** A flat barrel can serve hundreds of different class names. Group its direct leaves once. */
  private starTargets(file: string, sources: readonly string[]) {
    let targets = this.stars.get(file);
    if (targets) return targets;
    targets = { byName: new Map(), barrels: [] };
    const unique = new Set<string>();
    const pending: string[] = [];
    const appendSources = (from: string, edges: readonly string[]) => {
      for (const edge of edges) {
        const to = this.target(from, edge);
        if (to !== undefined && !unique.has(to)) {
          unique.add(to);
          pending.push(to);
        }
      }
    };
    appendSources(file, sources);
    for (const target of pending) {
      const index = this.index(target);
      if (!index) continue;
      if (index.stars.length === 0) {
        this.addLeafNames(targets.byName, target, index);
      } else if (index.exports.size || index.named.size || index.explicit.size)
        targets.barrels.push(target);
      else appendSources(target, index.stars);
    }
    this.stars.set(file, targets);
    return targets;
  }

  private expand(
    file: string,
    name: string,
    follow: (target: string, name: string) => void,
  ): ExportResult {
    const index = this.index(file);
    if (!index) return undefined;
    const direct = index.exports.get(name);
    if (direct !== undefined) return direct;
    const named = index.named.get(name);
    if (named === null || (named === undefined && index.explicit.has(name))) return null;
    if (named !== undefined) {
      const target = this.target(file, named.source);
      if (target !== undefined) follow(target, named.imported);
    } else if (name !== 'default' && index.stars.length) {
      this.followStarExports(file, name, index.stars, follow);
    }
    return undefined;
  }

  private followStarExports(
    file: string,
    name: string,
    stars: readonly string[],
    follow: (target: string, name: string) => void,
  ) {
    const first = this.starChains?.get(file + '\0' + name);
    if (first !== undefined && !(first.length === 1 && first[0] === file)) {
      for (const target of first) follow(target, name);
      return;
    }
    if (!this.possibleStarSource(file, name)) return;
    const targets = this.starTargets(file, stars);
    for (const target of targets.byName.get(name) ?? []) follow(target, name);
    for (const target of targets.barrels) follow(target, name);
  }

  private exported(file: string, name: string) {
    const anchor = this.anchor(file, name);
    if (anchor === undefined) return undefined;
    const result = uniqueReachable(this.exports, anchor + '\0' + name, (key, follow) => {
      const split = key.indexOf('\0');
      return this.expand(key.slice(0, split), key.slice(split + 1), (file, name) => {
        const target = this.anchor(file, name);
        if (target !== undefined) follow(target + '\0' + name);
      });
    });
    return result?.declaration;
  }

  follow(file: string, ref: NestBaseRef | undefined): ResolvedClass | undefined {
    if (ref === undefined) return undefined;
    if ('local' in ref) return this.index(file)?.locals.get(ref.local);
    const target = this.target(file, ref.source);
    return target === undefined ? undefined : this.exported(target, ref.name);
  }
}

interface MountedController {
  readonly order: number;
  readonly filePath: string;
  readonly controller: NestOpenController;
}

interface ClassNode {
  readonly cls: ResolvedClass;
  readonly children: ClassNode[];
  readonly mounted: MountedController[];
}

interface ClassRoot {
  readonly root: ClassNode;
  readonly cycle: readonly ClassNode[];
}

/** Build the reachable inheritance forest, cutting one edge per class cycle. */
function inheritanceForest(
  files: readonly { readonly filePath: string; readonly facts: NestInheritanceFacts }[],
  lookup: NestClassLookup,
) {
  const nodes = new Map<ResolvedClass, ClassNode>();
  const roots: ClassRoot[] = [];
  const ensure = (start: ResolvedClass) => {
    const path = new Map<ResolvedClass, ClassNode>();
    let cls: ResolvedClass | undefined = start;
    let child: ClassNode | undefined;
    while (cls && !nodes.has(cls)) {
      const node: ClassNode = { cls, children: child ? [child] : [], mounted: [] };
      path.set(cls, node);
      nodes.set(cls, node);
      child = node;
      cls = cls.facts.names === null ? undefined : lookup.follow(cls.filePath, cls.facts.base);
    }
    if (!child) return;
    if (!cls) roots.push({ root: child, cycle: [] });
    else if (!path.has(cls)) nodes.get(cls).children.push(child);
    else {
      // Parent-to-child evaluation starts after priming every member's own declarations.
      const members = [...path.values()];
      const cycle = members.slice(members.indexOf(nodes.get(cls))).reverse();
      roots.push({ root: child, cycle });
    }
  };
  let order = 0;
  for (const { filePath, facts } of files) {
    const mounts = new Set<string>();
    for (const controller of facts.controllers) {
      // Identical facts from same-line controllers expand to the same inherited origins.
      const mount = JSON.stringify(controller);
      if (mounts.has(mount)) continue;
      mounts.add(mount);
      const base = lookup.follow(filePath, controller.base);
      if (!base || (controller.nested && base.facts.constExpression)) continue;
      ensure(base);
      nodes.get(base).mounted.push({ filePath, controller, order: order++ });
    }
  }
  return roots;
}

interface RouteEntry {
  readonly name: string;
  readonly priority: number;
  readonly filePath: string;
  readonly route: NestInheritableRoute;
  readonly claim: string;
  readonly group: RouteEntry[];
  readonly next?: RouteEntry;
}

type EmitRoute = (entry: RouteEntry) => void;

interface ControllerGroup {
  readonly masked: ReadonlySet<string>;
  readonly mounts: EmitRoute[];
  lastClaim?: string;
}

interface HandlerAudience {
  readonly maskedCount: number;
  allowed?: ControllerGroup[];
}

/** Methods overridden by the same groups have the same eligible controllers.
 * Intern that membership incrementally: when adding one group, two masked
 * methods share a new identity exactly when they shared the previous one. */
function handlerAudiences(groups: readonly ControllerGroup[]) {
  const byName = new Map<string, HandlerAudience>();
  for (const group of groups) {
    const extended = new Map<HandlerAudience | undefined, HandlerAudience>();
    for (const name of group.masked) {
      const previous = byName.get(name);
      let current = extended.get(previous);
      if (!current) {
        current = { maskedCount: (previous?.maskedCount ?? 0) + 1 };
        extended.set(previous, current);
      }
      byName.set(name, current);
    }
  }
  return byName;
}

function publish(group: ControllerGroup, entry: RouteEntry) {
  group.lastClaim = entry.claim;
  for (const mount of group.mounts) mount(entry);
}

function offerAudience(
  audience: HandlerAudience | undefined,
  offered: Set<HandlerAudience>,
  groupCount: number,
) {
  if (!audience) return true;
  if (offered.has(audience)) return false;
  offered.add(audience);
  return audience.maskedCount !== groupCount;
}

/** Sets on a mount site retain controller input order, including after intersection. */
function firstUnmasked(mounts: ReadonlySet<EmitRoute>, hidden?: ReadonlySet<EmitRoute>) {
  for (const emit of mounts) if (!hidden?.has(emit)) return emit;
  return undefined;
}

function intersectMounts(left: Set<EmitRoute>, right: Set<EmitRoute>) {
  const [smaller, other] = left.size <= right.size ? [left, right] : [right, left];
  const intersection = new Set<EmitRoute>();
  for (const emit of smaller) if (other.has(emit)) intersection.add(emit);
  return intersection;
}

/** Walk one root-to-leaf path. Prototype overrides replace a method's whole
 * group together, even when a single method publishes thousands of paths.
 * Each URL list keeps nearest declarations first. Its group reference says
 * whether the prototype currently exposes the entry or a nearer override. */
class VisibleRoutes {
  private sequence = 0;
  private count = 0;
  private readonly methods = new Map<string, RouteEntry[]>();
  private readonly claims = new Map<string, RouteEntry>();

  private remaining(masked: ReadonlySet<string>) {
    let remaining = this.count;
    for (const name of masked) remaining -= this.methods.get(name)?.length ?? 0;
    return remaining;
  }

  private survivors(masked: ReadonlySet<string>): RouteEntry[] {
    const entries: RouteEntry[] = [];
    for (const [name, group] of this.methods) {
      if (!masked.has(name)) for (const item of group) entries.push(item);
    }
    return entries;
  }

  enter({ filePath, facts }: ResolvedClass) {
    const previousCount = this.count;
    const hidden = new Map<string, RouteEntry[]>();
    for (const name of facts.names ?? []) {
      const group = this.methods.get(name);
      if (!group) continue;
      hidden.set(name, group);
      this.methods.delete(name);
      this.count -= group.length;
    }
    const added: RouteEntry[] = [];
    // The extractor has already selected the final prototype method for each name.
    // Distinct methods that claim the same URL keep their prototype-key order.
    for (let i = facts.routes.length - 1; i >= 0; i--) {
      const route = facts.routes[i];
      const name = route.prototypeKey ?? prototypePropertyKey(route.handlerName);
      const claim = nestRouteClaim(
        route.httpMethod,
        normalizeExtractedRoutePath(route.routePath, null),
        route.versions,
      );
      let group = this.methods.get(name);
      if (!group) {
        group = [];
        this.methods.set(name, group);
      }
      const entry: RouteEntry = {
        name,
        filePath,
        route,
        claim,
        group,
        next: this.claims.get(claim),
        priority: this.sequence++,
      };
      this.claims.set(claim, entry);
      group.push(entry);
      added.push(entry);
      this.count++;
    }
    return () => {
      this.count = previousCount;
      for (let i = added.length - 1; i >= 0; i--) {
        const entry = added[i];
        if (entry.next) this.claims.set(entry.claim, entry.next);
        else this.claims.delete(entry.claim);
        entry.group.pop();
        if (!entry.group.length) this.methods.delete(entry.name);
      }
      for (const [name, group] of hidden) this.methods.set(name, group);
    };
  }

  private visibleSurvivors(masked: ReadonlySet<string>) {
    const winners = new Map<string, RouteEntry>();
    for (const entry of this.survivors(masked)) {
      if ((winners.get(entry.claim)?.priority ?? -1) < entry.priority)
        winners.set(entry.claim, entry);
    }
    return winners.values();
  }

  private visible(masked: ReadonlySet<string>): Iterable<RouteEntry> {
    const remaining = this.remaining(masked);
    if (remaining === 0) return [];
    if (remaining <= this.claims.size) return this.visibleSurvivors(masked);

    // A URL can retain many shadowed declarations. Once probing those lists
    // costs as much as visiting the live routes, select from the live set.
    const winners: RouteEntry[] = [];
    let probes = 0;
    for (const first of this.claims.values()) {
      for (let entry: RouteEntry | undefined = first; entry; entry = entry.next) {
        if (++probes > remaining) return this.visibleSurvivors(masked);
        const name = entry.name;
        if (!masked.has(name) && this.methods.get(name) === entry.group) {
          winners.push(entry);
          break;
        }
      }
    }
    return winners;
  }

  /** Walk a URL's live declarations in precedence order for all controller
   * groups at once. After offering a handler to its audience, another handler
   * with the same audience cannot win this claim for any remaining group. */
  private selectClaim(
    winner: RouteEntry,
    groups: readonly ControllerGroup[],
    audiences: ReadonlyMap<string, HandlerAudience>,
  ) {
    const offered = new Set<HandlerAudience>();
    let pending: Set<ControllerGroup> | undefined;
    let remaining = groups.length;
    for (let entry: RouteEntry | undefined = winner; entry && remaining; entry = entry.next) {
      const name = entry.name;
      if (this.methods.get(name) !== entry.group) continue;
      const audience = audiences.get(name);
      if (!offerAudience(audience, offered, groups.length)) continue;

      // For a frequently overridden method, enumerate the few groups that
      // inherit it. Building that complement once costs at most twice its
      // override count. Otherwise enumerate only the groups still waiting.
      const allowedCount = groups.length - (audience?.maskedCount ?? 0);
      let candidates: Iterable<ControllerGroup>;
      if (audience && allowedCount <= audience.maskedCount && allowedCount <= remaining) {
        candidates = audience.allowed ??= groups.filter((group) => !group.masked.has(name));
      } else {
        pending ??= new Set(groups.filter((group) => group.lastClaim !== winner.claim));
        candidates = pending;
      }
      for (const group of candidates) {
        if (group.lastClaim === winner.claim || group.masked.has(name)) continue;
        publish(group, entry);
        pending?.delete(group);
        remaining--;
      }
    }
  }

  private selectForClass(
    groups: readonly ControllerGroup[],
    winners = [...this.visible(new Set())],
  ) {
    const contested: ControllerGroup[] = [];
    for (const group of groups) {
      const remaining = this.remaining(group.masked);
      if (remaining === 0) continue;
      // A per-group scan visits every live method. Charge it to this group's own
      // overrides only when its surviving entries are at most as numerous.
      if (group.masked.size && remaining > group.masked.size) {
        contested.push(group);
        continue;
      }
      const entries = group.masked.size ? this.visibleSurvivors(group.masked) : winners;
      for (const entry of entries) publish(group, entry);
    }
    if (!contested.length) return;
    const audiences = handlerAudiences(contested);
    for (const winner of winners) this.selectClaim(winner, contested, audiences);
  }

  /** An indistinguishable source site can have several real override masks.
   * For each URL, the first eligible controller supplies an origin. Only mounts
   * masking that handler can still choose a lower-priority declaration. */
  private selectForSite(
    site: ReadonlyMap<ControllerGroup, MountedController>,
    winners: readonly RouteEntry[],
    routes: Map<string, InheritedRoute>,
  ) {
    const all = new Set<EmitRoute>();
    const hiddenByName = new Map<string, Set<EmitRoute>>();
    for (const [group, mount] of site) {
      const emit = this.mount(mount, routes);
      all.add(emit);
      for (const name of group.masked) {
        const hidden = hiddenByName.get(name);
        if (hidden) hidden.add(emit);
        else hiddenByName.set(name, new Set([emit]));
      }
    }
    for (const winner of winners) this.selectSiteClaim(winner, all, hiddenByName);
  }

  private selectSiteClaim(
    winner: RouteEntry,
    all: Set<EmitRoute>,
    hiddenByName: ReadonlyMap<string, Set<EmitRoute>>,
  ) {
    let pending = all;
    const offered = new Set<string>();
    for (let entry: RouteEntry | undefined = winner; entry && pending.size; entry = entry.next) {
      const name = entry.name;
      const hidden = hiddenByName.get(name);
      if (this.methods.get(name) !== entry.group || hidden?.size === all.size || offered.has(name))
        continue;
      offered.add(name);
      const emit = firstUnmasked(pending, hidden);
      if (!emit) continue;
      emit(entry);
      if (!hidden || !entry.next) return;
      pending = pending === all ? hidden : intersectMounts(pending, hidden);
    }
  }

  private groupMounts(mounts: readonly MountedController[]) {
    // Only overrides of currently visible handlers can change which route wins.
    const groups = new Map<string, ControllerGroup>();
    const sites = new Map<string, Map<ControllerGroup, MountedController>>();
    for (const mount of mounts) {
      const { controller, filePath } = mount;
      const overrides = controller.redeclared.filter((name) => this.methods.has(name));
      const key = JSON.stringify(overrides);
      let group = groups.get(key);
      if (!group) {
        group = { masked: new Set(overrides), mounts: [] };
        groups.set(key, group);
      }
      // A source site can contain several controllers on one line. Identical
      // claims and effective overrides on this base produce the same origins.
      const site = JSON.stringify([
        filePath,
        controller.lineNumber,
        controller.prefix,
        controller.claimed,
      ]);
      const choices = sites.get(site);
      if (!choices) sites.set(site, new Map([[group, mount]]));
      else if (!choices.has(group)) choices.set(group, mount);
    }

    return { groups, sites };
  }

  mountControllers(mounts: readonly MountedController[], routes: Map<string, InheritedRoute>) {
    if (mounts.length <= 1) {
      for (const mount of mounts) {
        const emit = this.mount(mount, routes);
        for (const entry of this.visible(new Set(mount.controller.redeclared))) emit(entry);
      }
      return;
    }

    const { groups, sites } = this.groupMounts(mounts);
    let winners: RouteEntry[] | undefined;
    for (const choices of sites.values()) {
      if (choices.size === 1) {
        const [[group, mount]] = choices;
        group.mounts.push(this.mount(mount, routes));
      } else {
        winners ??= [...this.visible(new Set())];
        this.selectForSite(choices, winners, routes);
      }
    }
    const individual = [...groups.values()].filter((group) => group.mounts.length);
    if (individual.length === 1) {
      const [group] = individual;
      for (const entry of this.visible(group.masked)) publish(group, entry);
    } else if (individual.length > 1) this.selectForClass(individual, winners);
  }

  private mount(
    { filePath, controller, order }: MountedController,
    routes: Map<string, InheritedRoute>,
  ) {
    const prefix = controller.prefix === '' ? null : controller.prefix;
    const claimed = new Set(controller.claimed);
    return (entry: RouteEntry) => {
      const { route } = entry;
      const { httpMethod, routePath } = route;
      const url = normalizeExtractedRoutePath(routePath, prefix);
      const claim = nestRouteClaim(httpMethod, url, route.versions);
      if (claimed.has(claim)) return;
      claimed.add(claim);
      const row: InheritedRoute = {
        controllerOrder: order,
        methodPriority: entry.priority,
        filePath,
        routePath,
        httpMethod,
        decoratorName: route.decoratorName,
        lineNumber: controller.lineNumber,
        prefix,
        handlerName: route.handlerName,
        handlerFilePath: entry.filePath,
        handlerRange: route.handlerRange,
        url,
        // The handler's version travels with it; the controller's is the mounting class's.
        ...(route.versions === undefined ? {} : { nestVersions: route.versions }),
      };
      const key = originKey(row);
      // Forest traversal may visit an identical origin from a later controller first.
      const previous = routes.get(key);
      if (previous && previous.controllerOrder <= order) return;
      routes.set(key, row);
    };
  }
}

function mountTree({ root, cycle }: ClassRoot, routes: Map<string, InheritedRoute>) {
  const visible = new VisibleRoutes();
  for (const node of cycle) visible.enter(node.cls);
  const stack: (ClassNode | (() => void))[] = [root];
  while (stack.length) {
    const visit = stack.pop();
    if (typeof visit === 'function') visit();
    else {
      stack.push(visible.enter(visit.cls));
      visible.mountControllers(visit.mounted, routes);
      for (const child of visit.children) stack.push(child);
    }
  }
}

export function resolveNestInheritedRoutes(
  files: readonly { readonly filePath: string; readonly facts: NestInheritanceFacts }[],
  resolveImportTargets: (fromFile: string, moduleSpecifier: string) => readonly string[],
  lookup = new NestClassLookup(
    new Map(files.map((file) => [file.filePath, file.facts])),
    resolveImportTargets,
  ),
): ExtractedDecoratorRoute[] {
  const routes = new Map<string, InheritedRoute>();
  for (const root of inheritanceForest(files, lookup)) mountTree(root, routes);
  // Keep distinct declarations through route selection, including controllers on
  // one line. Equal collation keys retain controller and method declaration order.
  return [...routes.values()]
    .sort(
      (left, right) =>
        left.filePath.localeCompare(right.filePath) ||
        left.lineNumber - right.lineNumber ||
        left.url.localeCompare(right.url) ||
        left.httpMethod.localeCompare(right.httpMethod) ||
        left.controllerOrder - right.controllerOrder ||
        right.methodPriority - left.methodPriority,
    )
    .map(({ url: _url, controllerOrder: _order, methodPriority: _priority, ...route }) => route);
}
