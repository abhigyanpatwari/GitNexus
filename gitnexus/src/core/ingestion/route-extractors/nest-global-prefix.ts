/**
 * The global prefix a NestJS application serves its controllers under.
 *
 * `app.setGlobalPrefix('api')` sits in the bootstrap file, far from any
 * decorator: `nest.ts` reads a controller and stores `/venues/search` for a
 * route the application serves at `/api/venues/search`. Nothing in the
 * controller's file says which application mounts it, so the answer is joined
 * here, once every file has been read, from three kinds of fact:
 *   - an application: `NestFactory.create(RootModule)` and the prefix set on
 *     the value it returns ({@link NestApplicationFacts});
 *   - a module: the controllers and modules a `@Module()` class lists
 *     ({@link NestModuleFacts});
 *   - a controller: the prefixes its routes already carry, one per mount path
 *     (`NestClassFacts.controllerPrefixes`).
 *
 * A controller takes an application's prefix only when the application's root
 * module REACHES it through those lists, the way Nest's scanner walks them.
 * Reachability is the whole proof: a directory layout or a file name is never
 * read as one, since a repository may hold several applications, and a
 * controller declared in a spec file belongs to none of them.
 *
 * Whatever cannot be proved leaves the route where it is today, at its
 * controller-relative URL: an application without a readable prefix, a
 * controller no root module reaches, an exclusion that may or may not match.
 * A missing prefix is the state every NestJS route was in before this module;
 * a prefix on a route the application serves without it would be an invented
 * URL. A controller two applications serve under different prefixes gets both
 * URLs, as FastAPI routers mounted twice do.
 *
 * URI versioning (`app.enableVersioning()`) puts a segment such as `/v1`
 * between the prefix and the controller path. Nest takes the version of the
 * handler's `@Version()`, else the `version` of its `@Controller()`, else the
 * application's `defaultVersion`; a route with none of them keeps no segment,
 * `VERSION_NEUTRAL` an empty one, and a list of versions one URL each. An
 * exclusion is matched against the path without the version, and an excluded
 * route keeps its version: `/v1/health`, not `/api/v1/health`. A version this
 * module cannot read, or one whose segment doubles a slash, leaves the route
 * where it is, as an unreadable prefix does. An empty list of versions, which
 * Nest serves nowhere, drops it.
 */

import type { ExtractedDecoratorRoute } from '../workers/parse-worker.js';
import type { NestBaseRef, NestClassFacts, NestInheritanceFacts } from './nest-inherited-routes.js';
import { normalizeExtractedRoutePath } from './route-path.js';

/**
 * One entry of `setGlobalPrefix(prefix, { exclude })`: a route the application
 * serves outside its prefix.
 */
export interface NestPrefixExclusion {
  /** The path as written, before any normalization. */
  readonly path: string;
  /** Upper-case verb of a `{ path, method }` entry. Absent: every method, as for a string entry. */
  readonly method?: string;
}

/** A prefix read off one application, with the routes it leaves out. */
export interface NestGlobalPrefix {
  readonly prefix: string;
  readonly exclude: readonly NestPrefixExclusion[];
}

/**
 * A version a route is served under: the version itself, or `null` for
 * `VERSION_NEUTRAL`, which Nest serves without a version segment.
 */
export type NestVersion = string | null;

/** A possible version override blocks falling back to the controller or application. */
export const UNREADABLE_NEST_VERSIONS = false;

/**
 * What a `@Version()`, a controller's `version` option or a `defaultVersion`
 * declares: one entry per version, none for an empty list, which Nest serves
 * nowhere, or `false` when the decorator's identity or its value is uncertain.
 */
export type NestVersions = readonly NestVersion[] | typeof UNREADABLE_NEST_VERSIONS;

/** Only a Nest handler can override the version of its mounting controller. */
export interface NestDecoratorRoute extends ExtractedDecoratorRoute {
  readonly nestVersions?: NestVersions;
}

/** URI versioning, the one kind that changes a route's URL. */
export interface NestUriVersioning {
  /** The text before the version in its segment: `v` unless the application sets `prefix`. */
  readonly prefix: string;
  /** The versions of a controller that declares none, from `defaultVersion`. */
  readonly defaultVersions?: NestVersions;
}

/** One `NestFactory.create(RootModule)` call and what its file proves about the application. */
export interface NestApplicationFacts {
  /** Absent for a factory call whose root is dynamic or locally shadowed. */
  readonly root?: NestBaseRef;
  /**
   * The prefix every route of the application is served under. Absent when the
   * file sets none, or sets one this module cannot vouch for; either way the
   * application's routes keep their controller-relative URLs. Empty when the
   * file enables versioning without setting a prefix.
   */
  readonly globalPrefix?: NestGlobalPrefix;
  /**
   * URI versioning, set with the prefix by the same bootstrap. Header, media
   * type and custom versioning leave URLs as they are and are not recorded.
   */
  readonly versioning?: NestUriVersioning;
  /**
   * Framework observers that received the application. A locally resolved
   * replacement can change its prefix.
   */
  readonly handedTo?: readonly string[];
}

/** What a `@Module()` class lists. Entries this module cannot read are left out. */
export interface NestModuleFacts {
  readonly controllers: readonly NestBaseRef[];
  readonly imports: readonly NestBaseRef[];
  /** Other controllers or modules may be present beyond the known entries. */
  readonly incomplete?: true;
  /**
   * The module registers module paths (`RouterModule.register`). They sit
   * between the prefix and the controller path, and are not modelled yet, so
   * an application that reaches this module keeps its routes where they are.
   */
  readonly routed?: true;
}

interface ResolvedNestClass {
  readonly filePath: string;
  readonly facts: NestClassFacts;
}

/** The part of the class lookup this module needs: one reference, one declaration. */
export interface NestClassResolver {
  follow(file: string, ref: NestBaseRef | undefined): ResolvedNestClass | undefined;
}

type NestFile = { readonly filePath: string; readonly facts: NestInheritanceFacts };

/**
 * Where one application serves its controllers: its prefix, and its URI
 * versioning if it has one. `null`: the application serves the controller, at
 * a URL its prefix does not establish.
 */
type Mount = (NestGlobalPrefix & { readonly versioning?: NestUriVersioning }) | null;

/** Characters path-to-regexp gives a meaning to, in the syntaxes Nest 8 to 12 accept. */
const PATTERN_SYNTAX = /[:*{}()[\]+?!\\]/;

/** The form Nest compares paths in: one leading slash, no trailing one, case folded. */
const comparablePath = (path: string) => normalizeExtractedRoutePath(path, null).toLowerCase();

// A bare :name occupies exactly one non-empty segment in the router versions Nest supports.
function namedSegmentMatch(entry: string, routePath: string): boolean | undefined {
  if (entry.includes('//')) return undefined;
  const segments = comparablePath(entry).split('/');
  const named = /^:[a-z_][a-z0-9_]*$/i;
  if (segments.some((segment) => PATTERN_SYNTAX.test(segment) && !named.test(segment)))
    return undefined;
  const route = routePath.split('/');
  return (
    segments.length === route.length &&
    segments.every((segment, i) =>
      named.test(segment) ? route[i].length > 0 : segment === route[i],
    )
  );
}

/**
 * Whether an exclusion's path matches a route's, or `undefined` when only
 * path-to-regexp could tell.
 *
 * Nest compares the declared route path case-insensitively and ignores a
 * trailing slash. Literal segments and bare named parameters have stable
 * semantics across supported versions. For other patterns, only the text
 * before the first special character can establish a mismatch.
 * When that text ends on a slash, it ends a segment: `health/{*rest}` matches
 * `/health` and the paths below it, and not `/healthful`. When it does not,
 * the pattern continues the segment, and `health{*rest}` matches both.
 */
function exclusionMatches(entry: string, routePath: string): boolean | undefined {
  const special = entry.search(PATTERN_SYNTAX);
  if (special < 0) return comparablePath(entry) === routePath;
  const matched = namedSegmentMatch(entry, routePath);
  if (matched !== undefined) return matched;
  const literal = entry.slice(0, special);
  const head = comparablePath(literal);
  // No literal text at all: any path may match.
  if (head === '/') return undefined;
  const reachable = literal.endsWith('/')
    ? routePath === head || routePath.startsWith(head + '/')
    : routePath.startsWith(head);
  return reachable ? undefined : false;
}

/**
 * Whether the application serves a route outside its prefix: `true`, `false`,
 * or `undefined` when an exclusion that applies to the route's method may or
 * may not match its path.
 *
 * A string entry applies to every method. A `{ path, method }` entry applies
 * to the routes declared with that method, so it leaves an `@All()` route
 * under the prefix: Nest compares the two `RequestMethod` values and `ALL` is
 * not `GET`.
 */
function isExcluded(
  exclude: readonly NestPrefixExclusion[],
  routePath: string,
  httpMethod: string,
): boolean | undefined {
  let excluded: boolean | undefined = false;
  for (const entry of exclude) {
    if (entry.method !== undefined && entry.method !== httpMethod) continue;
    const matches = exclusionMatches(entry.path, routePath);
    if (matches) return true;
    if (matches === undefined) excluded = undefined;
  }
  return excluded;
}

/** The key a route shares with the controller that mounts it: its file and controller prefix. */
const controllerKey = (filePath: string, prefix: string) => filePath + '\0' + prefix;

/**
 * Every controller of the project, keyed like its routes: once per mount path.
 * Two controllers of one file may share a prefix; the routes of both then
 * carry the same key and nothing tells them apart, so the key keeps every
 * class that uses it.
 */
function indexControllers(files: readonly NestFile[]) {
  const controllers = new Map<string, NestClassFacts[]>();
  for (const { filePath, facts } of files) {
    for (const cls of facts.classes) {
      for (const prefix of cls.controllerPrefixes ?? []) {
        const key = controllerKey(filePath, prefix);
        const sharing = controllers.get(key);
        if (sharing) sharing.push(cls);
        else controllers.set(key, [cls]);
      }
    }
  }
  return controllers;
}

/** Where an application serves its controllers, as far as its facts prove it. */
function mountOf({ globalPrefix, versioning }: NestApplicationFacts): Mount {
  // For a version-only bootstrap, boundMount supplies { prefix: '', exclude: [] }.
  if (!globalPrefix) return null;
  return versioning ? { ...globalPrefix, versioning } : globalPrefix;
}

/**
 * A package observer recognized at the call site can still resolve to a local
 * implementation. That implementation may overwrite the bootstrap prefix.
 */
function applications(
  files: readonly NestFile[],
  resolveImportTargets: (fromFile: string, moduleSpecifier: string) => readonly string[],
) {
  const out: { filePath: string; root?: NestBaseRef; mount: Mount }[] = [];
  for (const { filePath, facts } of files) {
    for (const application of facts.applications ?? []) {
      const escapes = application.handedTo?.some(
        (source) => resolveImportTargets(filePath, source).length > 0,
      );
      out.push({ filePath, root: application.root, mount: escapes ? null : mountOf(application) });
    }
  }
  return out;
}

/**
 * The controllers one root module reaches, and whether a module on the way
 * registers module paths. Each module is expanded once, so a cycle of
 * `forwardRef` imports ends and a module two branches import costs one visit.
 */
function reach(root: ResolvedNestClass, lookup: NestClassResolver) {
  const controllers = new Set<NestClassFacts>();
  const seen = new Set<NestClassFacts>([root.facts]);
  const pending = [root];
  let routed = false;
  let incomplete = false;
  const follow = (file: string, ref: NestBaseRef) => {
    const resolved = lookup.follow(file, ref);
    incomplete ||= resolved === undefined;
    return resolved;
  };
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const module = next.facts.module;
    incomplete ||= module === undefined || module.incomplete === true;
    if (!module) continue;
    routed ||= module.routed === true;
    for (const ref of module.controllers) {
      const controller = follow(next.filePath, ref);
      if (controller?.facts.controllerPrefixes !== undefined) controllers.add(controller.facts);
    }
    for (const ref of module.imports) {
      const imported = follow(next.filePath, ref);
      if (!imported || seen.has(imported.facts)) continue;
      seen.add(imported.facts);
      pending.push(imported);
    }
  }
  return { controllers, routed, incomplete };
}

/** An incomplete second root can also serve the controller at its original URL. */
function retainPossibleMounts(
  mounts: Map<NestClassFacts, Mount[]>,
  reached: Iterable<ReturnType<typeof reach>>,
  unknownRoot: boolean,
): void {
  // Count the partial roots that already prove each controller without a pairwise scan.
  const known = new Map<NestClassFacts, number>();
  let partialRoots = 0;
  for (const root of reached) {
    if (!root.incomplete) continue;
    partialRoots++;
    for (const controller of root.controllers)
      known.set(controller, (known.get(controller) ?? 0) + 1);
  }
  if (unknownRoot || partialRoots) {
    for (const [controller, served] of mounts) {
      if (unknownRoot || (known.get(controller) ?? 0) < partialRoots) served.push(null);
    }
  }
}

/** The mounts of each controller, one per application that serves it. */
function mountsByController(
  files: readonly NestFile[],
  lookup: NestClassResolver,
  resolveImportTargets: (fromFile: string, moduleSpecifier: string) => readonly string[],
) {
  const mounts = new Map<NestClassFacts, Mount[]>();
  // Applications of one repository often share a root module; walk it once.
  const reached = new Map<NestClassFacts, ReturnType<typeof reach>>();
  let unknownRoot = false;
  for (const application of applications(files, resolveImportTargets)) {
    const root = application.root && lookup.follow(application.filePath, application.root);
    if (!root) {
      unknownRoot = true;
      continue;
    }
    let graph = reached.get(root.facts);
    if (!graph) {
      graph = reach(root, lookup);
      reached.set(root.facts, graph);
    }
    const mount = graph.routed ? null : application.mount;
    for (const controller of graph.controllers) {
      const served = mounts.get(controller);
      if (served) served.push(mount);
      else mounts.set(controller, [mount]);
    }
  }
  retainPossibleMounts(mounts, reached.values(), unknownRoot);
  return mounts;
}

/**
 * The version segments a route takes under one application: `['']` when it
 * takes none, `/v1` and the like for each version it declares or inherits,
 * none at all for an empty list, which Nest serves nowhere, and `undefined`
 * when the version that applies cannot be read or written as a plain path.
 * Nest takes the handler's version, else the controller's, else the
 * application's default.
 */
function versionSegments(
  route: NestDecoratorRoute,
  versioning: NestUriVersioning | undefined,
  controllerVersions: NestVersions | undefined,
): readonly string[] | undefined {
  if (!versioning) return [''];
  const versions = route.nestVersions ?? controllerVersions ?? versioning.defaultVersions;
  if (versions === undefined) return [''];
  if (versions === UNREADABLE_NEST_VERSIONS) return undefined;
  const segments = versions.map((version) =>
    version === null ? '' : `/${versioning.prefix}${version}`,
  );
  // Nest keeps a doubled slash (`prefix: '/v'` serves `/api//v1/cats`), which the join would drop.
  return segments.some((segment) => segment.includes('//')) ? undefined : segments;
}

/**
 * The URLs one application gives a route, by URL, or `undefined` when it may
 * serve the route where it already is: possibly excluded, or under a version
 * this module cannot read.
 */
function urlsUnder(
  route: NestDecoratorRoute,
  mount: NonNullable<Mount>,
  controllerVersions: NestVersions | undefined,
): Map<string, ExtractedDecoratorRoute> | undefined {
  const segments = versionSegments(route, mount.versioning, controllerVersions);
  if (segments === undefined) return undefined;
  const byUrl = new Map<string, ExtractedDecoratorRoute>();
  // An empty list serves nothing, regardless of which prefix would apply.
  if (!segments.length) return byUrl;
  const own = route.prefix ?? null;
  const url = (prefix: string | null) => normalizeExtractedRoutePath(route.routePath, prefix);
  // The exclusions are matched against the path without its version.
  const excluded = isExcluded(mount.exclude, url(own).toLowerCase(), route.httpMethod);
  if (excluded === undefined) return undefined;
  for (const segment of segments) {
    // The join collapses the slashes, so an empty prefix or `/` adds nothing.
    const base = normalizeExtractedRoutePath(segment, excluded ? '' : mount.prefix);
    const prefix = normalizeExtractedRoutePath(own ?? '', base).slice(1);
    // A client whose base URL holds the mount, version included, writes `${API}/cats`.
    const mountedUrl = url(prefix);
    byUrl.set(
      mountedUrl,
      mountedUrl === url(own) ? route : { ...route, prefix, unmountedPrefix: own },
    );
  }
  return byUrl;
}

/**
 * The routes one route becomes: itself where an application serves it at the
 * URL it already has, and a copy at each URL a prefix or a version gives it.
 * Two applications that agree on a URL yield it once.
 */
function mounted(
  route: NestDecoratorRoute,
  mounts: readonly Mount[],
  controllerVersions: NestVersions | undefined,
): readonly ExtractedDecoratorRoute[] {
  const ownUrl = normalizeExtractedRoutePath(route.routePath, route.prefix ?? null);
  const byUrl = new Map<string, ExtractedDecoratorRoute>();
  for (const mount of mounts) {
    const urls = mount && urlsUnder(route, mount, controllerVersions);
    if (urls) for (const [mountedUrl, copy] of urls) byUrl.set(mountedUrl, copy);
    else byUrl.set(ownUrl, route);
  }
  return [...byUrl.values()];
}

/**
 * How the applications of a project re-mount a NestJS route, or `undefined`
 * when the project has no application whose root module reaches a controller.
 *
 * The returned function answers for one route: the route itself when no
 * application proves another URL for it, or one copy per URL. It is given
 * every decorator route of the project, so it recognizes its own by
 * `isNestRoute` and by the controller key, and returns anything else as is.
 */
export function resolveNestGlobalPrefixes(
  files: readonly NestFile[],
  lookup: NestClassResolver,
  resolveImportTargets: (fromFile: string, moduleSpecifier: string) => readonly string[],
  isNestRoute: (route: ExtractedDecoratorRoute) => boolean,
): ((route: ExtractedDecoratorRoute) => readonly ExtractedDecoratorRoute[]) | undefined {
  const mounts = mountsByController(files, lookup, resolveImportTargets);
  if (mounts.size === 0) return undefined;
  const controllers = indexControllers(files);
  const signature = (cls: NestClassFacts) => {
    const served = mounts.get(cls) ?? [];
    // A controller's version only places its routes under URI versioning.
    const versioned = served.some((mount) => mount?.versioning);
    return JSON.stringify([served, versioned ? (cls.controllerVersions ?? null) : null]);
  };

  return (route) => {
    if (!isNestRoute(route)) return [route];
    const sharing = controllers.get(controllerKey(route.filePath, route.prefix ?? ''));
    if (sharing === undefined) return [route];
    const served = mounts.get(sharing[0]);
    if (served === undefined) return [route];
    // Controllers that share the key must agree, or the route could be either's.
    if (sharing.length > 1) {
      const first = signature(sharing[0]);
      if (sharing.some((cls) => signature(cls) !== first)) return [route];
    }
    return mounted(route, served, sharing[0].controllerVersions);
  };
}
