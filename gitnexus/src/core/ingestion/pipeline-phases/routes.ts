/**
 * Phase: routes
 *
 * Builds the route registry (Next.js, Expo, PHP, Laravel, decorator-based)
 * and creates Route graph nodes + HANDLES_ROUTE edges.
 * Also links middleware, processes fetch() calls, and scans HTML templates.
 *
 * @deps    parse
 * @reads   allPaths, allExtractedRoutes, allDecoratorRoutes, allFetchCalls
 * @writes  graph (Route nodes, HANDLES_ROUTE, FETCHES_FROM edges)
 * @output  routeRegistry, handlerContents
 */

import type { Range } from 'gitnexus-shared';
import type { PipelinePhase, PipelineContext, PhaseResult } from './types.js';
import { getPhaseOutput } from './types.js';
import type { ParseOutput } from './parse.js';
import type { ExtractedFetchCall } from '../workers/parse-worker.js';
import { isTemplateRouteCandidate } from '../utils/template-file.js';
import { nextjsFileToRouteURL, normalizeFetchURL } from '../route-extractors/nextjs.js';
import {
  buildFetchWrapperIndex,
  type WrapperRequestUrl,
} from '../route-extractors/fetch-wrapper-index.js';
import { urlBaseLabel, withUrlBasePath } from '../route-extractors/fetch-url-base.js';
import { expoFileToRouteURL } from '../route-extractors/expo.js';
import { phpFileToRouteURL } from '../route-extractors/php.js';
import {
  extractResponseShapes,
  extractPHPResponseShapes,
} from '../route-extractors/response-shapes.js';
import {
  extractMiddlewareChain,
  extractNextjsMiddlewareConfig,
  findNextjsMiddlewareFiles,
  compileMatcher,
  compiledMatcherMatchesRoute,
} from '../route-extractors/middleware.js';
import {
  requestRouteKeys,
  processNextjsFetchRoutes,
  type HeadRoutes,
  type MountedFetchRoutes,
  type MountedRouteCollision,
} from '../call-processor.js';
import { reconcileDispatchGuardRoutes } from '../route-extractors/dispatch-guard.js';
import { DATA_ROUTE_TABLE_SOURCE } from '../route-extractors/data-route-table.js';
import { servesHeadViaGet } from '../route-extractors/framework-route-resolver.js';
import type { FrameworkRoute } from '../route-extractors/framework-route-types.js';
import {
  normalizeExtractedRoutePath,
  normalizeRouteMethod,
  routeNodeKey,
} from '../route-extractors/route-path.js';
import { generateId } from '../../../lib/utils.js';
import { readFileContents } from '../filesystem-walker.js';
import { isDev } from '../utils/env.js';

import { logger } from '../../logger.js';
export { isTemplateRouteCandidate } from '../utils/template-file.js';

const EXPO_NAV_PATTERNS = [
  /router\.(push|replace|navigate)\(\s*['"`]([^'"`]+)['"`]/g,
  /<Link\s+[^>]*href=\s*['"`]([^'"`]+)['"`]/g,
];

export interface RouteEntry {
  filePath: string;
  source: string;
  headOrder?: FrameworkRoute['headOrder'];
  /**
   * The route's URL path (leading-slash, prefix-joined). This is the Route
   * node's `name`. Stored explicitly because the registry is keyed by the
   * `(method, url)` identity (`routeNodeKey`), so the key is no longer the URL
   * — downstream URL consumers (middleware/fetch matching) read this instead.
   */
  url: string;
  /**
   * HTTP verb for this route when ingestion knows it structurally
   * (Spring/Laravel framework routes and decorator routes carry
   * `httpMethod`; filesystem-derived routes — Next.js/Expo/PHP file
   * routes — do not, so this stays undefined for them). Persisted onto
   * the Route node so downstream contract extraction can read the verb
   * from the graph instead of re-parsing the handler source.
   */
  method?: string;
  /**
   * File containing the recorded handler range. An inherited NestJS handler
   * may live in a different file from the controller that mounts the route.
   * The route, its file edge and its middleware stay with the controller.
   */
  handlerFilePath?: string;
  /** Range of that handler's declaration in `handlerFilePath`. */
  handlerRange?: Range;
  /**
   * The URL the route had before a mount declared in another file moved it
   * (`ExtractedDecoratorRoute.unmountedPrefix`). Only requests with evidence
   * of an omitted base can match this alias.
   */
  unmountedUrl?: string;
}

export interface RoutesOutput {
  routeRegistry: Map<string, RouteEntry>;
}

export interface TemplateFetchCall {
  filePath: string;
  fetchURL: string;
  lineNumber: number;
}

/** Preserve the caller's base only when the wrapper forwards that URL before any suffix. */
function forwardedRequest(
  call: ExtractedFetchCall,
  fetchURL: string,
  httpMethod?: string,
): ExtractedFetchCall {
  if (!fetchURL.startsWith(call.fetchURL))
    return { ...call, fetchURL, httpMethod, hasOmittedBase: undefined, mountedFetchURL: undefined };
  let mountedFetchURL = call.mountedFetchURL;
  if (mountedFetchURL != null) mountedFetchURL += fetchURL.slice(call.fetchURL.length);
  return { ...call, fetchURL, httpMethod, mountedFetchURL };
}

function mountedFetchRoutes(
  routeRegistry: ReadonlyMap<string, RouteEntry>,
  routeUrlToKeys: Map<string, string[]>,
  preSeeded: ReadonlySet<string>,
  collisions?: ReadonlyMap<string, MountedRouteCollision>,
): MountedFetchRoutes | undefined {
  // A client often holds the mount in its base URL: `${API_URL}/venues` with
  // `API_URL` ending in `/api` reaches the route served at `/api/venues`, and
  // only `/venues` is left once the unknown base is stripped. Such a consumer
  // matches the URL the route had before the mount. Keep aliases alongside
  // served routes until the request method is known.
  const mountedMethods = new Map<string, string | undefined>();
  let urlsIncludingMountAliases = routeUrlToKeys;
  for (const [routeKey, entry] of routeRegistry) {
    const alias = entry.unmountedUrl ?? collisions?.get(routeKey)?.alias;
    if (alias === undefined || preSeeded.has(routeKey)) continue;
    mountedMethods.set(routeKey, entry.method);
    if (urlsIncludingMountAliases === routeUrlToKeys)
      urlsIncludingMountAliases = new Map(routeUrlToKeys);
    // Copy a served bucket once. A literal request must never see these aliases.
    const sharing = urlsIncludingMountAliases.get(alias);
    if (sharing && sharing !== routeUrlToKeys.get(alias)) sharing.push(routeKey);
    else urlsIncludingMountAliases.set(alias, [...(sharing ?? []), routeKey]);
  }
  return mountedMethods.size
    ? {
        urls: urlsIncludingMountAliases,
        methods: mountedMethods,
        ordinary: new Set(collisions?.keys()),
      }
    : undefined;
}

function linkRouteOwner(
  graph: PipelineContext['graph'],
  routeNodeId: string,
  filePath: string,
  symbolId: string | undefined,
  reason: string,
): void {
  const owners = [generateId('File', filePath)];
  if (symbolId) owners.push(symbolId);
  for (const sourceId of owners)
    graph.addRelationship({
      id: generateId('HANDLES_ROUTE', `${sourceId}->${routeNodeId}`),
      sourceId,
      targetId: routeNodeId,
      type: 'HANDLES_ROUTE',
      confidence: 1,
      reason,
    });
}

/** A mount may also be served by a separate application at the same method and path. */
function linkOtherMountOwners(
  graph: PipelineContext['graph'],
  collisions: ParseOutput['mountedRouteCollisions'],
  selected: ParseOutput['selectedRoutes'],
  preSeeded: ReadonlySet<string>,
): void {
  for (const [key, collision] of collisions ?? []) {
    const routeNodeId = generateId('Route', key);
    if (preSeeded.has(key) || !graph.getNode(routeNodeId)) continue;
    const owner = selected.has(collision.ordinary.route) ? collision.mounted : collision.ordinary;
    const { route, symbolId } = owner;
    const node = symbolId ? graph.getNode(symbolId) : undefined;
    const reason =
      'decoratorName' in route
        ? (route.source ?? `decorator-${route.decoratorName}`)
        : 'framework-route';
    const dataFile = reason === DATA_ROUTE_TABLE_SOURCE ? node?.properties.filePath : undefined;
    const file = typeof dataFile === 'string' ? dataFile : route.filePath;
    linkRouteOwner(graph, routeNodeId, file, node?.id, reason);
  }
}

/** Route node key → files whose calls pass a URL that links to that route. */
function filesByRouteKey(
  calls: readonly ExtractedFetchCall[],
  routeUrlToKeys: Map<string, string[]>,
  mounts?: MountedFetchRoutes,
  headFallbackKeys?: HeadRoutes,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  // Cache identical request evidence across call sites.
  const routeKeysByUrl = new Map<string, string[] | undefined>();
  for (const call of calls) {
    const key = JSON.stringify({
      url: call.fetchURL,
      alias: call.hasOmittedBase,
      actual: call.mountedFetchURL,
      method: call.httpMethod,
      baseMethod: call.underBase ? call.urlBase?.method : undefined,
    });
    if (!routeKeysByUrl.has(key)) {
      const normalized = normalizeFetchURL(call.fetchURL);
      routeKeysByUrl.set(
        key,
        normalized
          ? requestRouteKeys(call, normalized, routeUrlToKeys, mounts, headFallbackKeys)
          : undefined,
      );
    }
    for (const routeKey of routeKeysByUrl.get(key) ?? []) {
      const files = out.get(routeKey) ?? new Set<string>();
      files.add(call.filePath);
      out.set(routeKey, files);
    }
  }
  return out;
}

/**
 * A file that passes a route's URL to a function not proven to send requests
 * may still consume it, so `api_impact` reports its consumer count as a lower
 * bound (#3488). Proven consumers and the route's own file are not counted.
 */
function markUnverifiedConsumers(
  graph: PipelineContext['graph'],
  routeUrlToKeys: Map<string, string[]>,
  provenCalls: readonly ExtractedFetchCall[],
  unprovenCalls: readonly ExtractedFetchCall[],
  mounts?: MountedFetchRoutes,
  headFallbackKeys?: HeadRoutes,
): void {
  const unproven = filesByRouteKey(unprovenCalls, routeUrlToKeys, mounts, headFallbackKeys);
  if (unproven.size === 0) return;
  const proven = filesByRouteKey(provenCalls, routeUrlToKeys, mounts, headFallbackKeys);
  for (const [routeKey, files] of unproven) {
    const route = graph.getNode(generateId('Route', routeKey));
    if (!route) continue;
    let count = 0;
    for (const file of files) {
      if (file !== route.properties.filePath && !proven.get(routeKey)?.has(file)) count++;
    }
    if (count > 0) route.properties.unverifiedConsumers = count;
  }
}

/**
 * The reading of a call under the path its base constant holds:
 * `${API_BASE}/users` with `API_BASE = '/api'` requests `/api/users`. It is a
 * second reading, beside the URL as written, where the leading `${…}` is an
 * origin. Both are kept: a proxy that drops the prefix or a mount this graph
 * does not join serves the request from the route the written URL reaches.
 * `underBase` names the base, `<name>=<path>`, for the edge the reading links.
 */
function readingUnderBase(
  call: ExtractedFetchCall,
): { fetchURL: string; underBase: string } | undefined {
  if (call.urlBase?.kind !== 'path') return undefined;
  const fetchURL = withUrlBasePath(call.fetchURL, call.urlBase.path);
  if (fetchURL === undefined) return undefined;
  return { fetchURL, underBase: `${urlBaseLabel(call.fetchURL)}=${call.urlBase.path}` };
}

/**
 * The requests a wrapper sends for one call, from the URLs it builds for the
 * argument as written and for the argument under its base path. The wrapper
 * sends one request per send it makes, and each reading names its request by
 * that send, so the two readings of one request share a site, as those of a
 * direct request do. Two sends of one URL are two requests.
 * A request one reading cannot evaluate is read alone: it never folds another
 * request of the wrapper into its site. A URL the base does not change is one
 * reading, and a call without a base has no second list. A URL only the
 * reading under the base gives carries `base`, as the reading of a direct
 * request does.
 */
export function requestsOfWrapperCall(
  written: readonly WrapperRequestUrl[],
  underBase: readonly WrapperRequestUrl[],
  nextSite: () => number,
  base: string,
): { fetchURL: string; site?: number; underBase?: string }[] {
  if (underBase.length === 0) return written.map(({ url }) => ({ fetchURL: url }));
  // The reading under the base names it, as for a direct request. A send whose two readings
  // agree is a plain request below, so no reading under the base needs a check against the URLs
  // other sends write.
  const asWritten = (fetchURL: string, site: number) => ({ fetchURL, site });
  const underTheBase = (fetchURL: string, site: number) => ({ fetchURL, site, underBase: base });
  const counterpart = new Map(underBase.map(({ flow, url }) => [flow, url]));
  const requests = written.flatMap(({ flow, url }) => {
    const other = counterpart.get(flow);
    counterpart.delete(flow);
    if (other === undefined || other === url) return [{ fetchURL: url }];
    const site = nextSite();
    return [asWritten(url, site), underTheBase(other, site)];
  });
  for (const url of counterpart.values()) requests.push(underTheBase(url, nextSite()));
  return requests;
}

/** Per-phase memoization for immutable source inputs. Undefined is a cached result too. */
function readOnce<T>(cache: Map<string, T>, key: string, read: () => T): T {
  if (cache.has(key)) return cache.get(key) as T;
  const value = read();
  cache.set(key, value);
  return value;
}

function handlerSymbolContent(
  sourceLines: readonly string[] | undefined,
  handlerNode: { properties: Record<string, unknown> } | undefined,
): string | undefined {
  if (handlerNode === undefined) return undefined;
  const startLine = handlerNode.properties.startLine;
  const endLine = handlerNode.properties.endLine;
  if (
    typeof startLine !== 'number' ||
    typeof endLine !== 'number' ||
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 0 ||
    endLine < startLine
  ) {
    return undefined;
  }
  return sourceLines?.slice(startLine, endLine + 1).join('\n');
}

/** The text a source range covers: 1-based lines, 0-based columns in UTF-16 units. */
function rangeContent(
  sourceLines: readonly string[] | undefined,
  range: Range,
): string | undefined {
  if (sourceLines === undefined) return undefined;
  const lines = sourceLines.slice(range.startLine - 1, range.endLine);
  if (lines.length === 0) return undefined;
  // The end first: on a single line both cuts apply to the same string.
  const last = lines.length - 1;
  lines[last] = lines[last].slice(0, range.endCol);
  lines[0] = lines[0].slice(range.startCol);
  return lines.join('\n');
}

const TEMPLATE_URL_PATTERNS: readonly RegExp[] = [
  /\b(?:action|href)\s*=\s*["']([^"']+)["']/gi,
  /\burl\s*:\s*["']([^"']+)["'](?!\s*\+)/g,
  // Laravel asset() points at static assets, not application routes; keep it
  // out of route matching so asset paths cannot collide with real route URLs.
  /\{\{[\s\S]{0,200}?\burl\(\s*["']([^"']+)["']\s*\)[\s\S]{0,200}?\}\}/g,
  /\{!![\s\S]{0,200}?\burl\(\s*["']([^"']+)["']\s*\)[\s\S]{0,200}?!\}/g,
];

const TEMPLATE_NAMED_ROUTE_PATTERNS: readonly RegExp[] = [
  // Parameterless Laravel route('name') helpers can be resolved from extracted
  // route names. Parameterized helpers are intentionally deferred because they
  // require binding runtime values onto route placeholders.
  /\{\{[\s\S]{0,200}?\broute\(\s*["']([^"']+)["']\s*\)[\s\S]{0,200}?\}\}/g,
  /\{!![\s\S]{0,200}?\broute\(\s*["']([^"']+)["']\s*\)[\s\S]{0,200}?!\}/g,
];

function hasRouteParameters(routeUrl: string): boolean {
  return /\{[^}]+\}/.test(routeUrl);
}

export function extractTemplateStaticFetchCalls(
  filePath: string,
  content: string,
  namedRouteUrls: ReadonlyMap<string, string> = new Map(),
): TemplateFetchCall[] {
  const calls: TemplateFetchCall[] = [];
  const seen = new Set<string>();

  for (const pattern of TEMPLATE_URL_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      const normalized = normalizeFetchURL(match[1]);
      if (!normalized) continue;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      calls.push({ filePath, fetchURL: normalized, lineNumber: 0 });
    }
  }

  for (const pattern of TEMPLATE_NAMED_ROUTE_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      const routeUrl = namedRouteUrls.get(match[1]);
      if (!routeUrl) continue;
      if (hasRouteParameters(routeUrl)) continue;
      const normalized = normalizeFetchURL(routeUrl);
      if (!normalized) continue;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      calls.push({ filePath, fetchURL: normalized, lineNumber: 0 });
    }
  }

  return calls;
}

export const routesPhase: PipelinePhase<RoutesOutput> = {
  name: 'routes',
  deps: ['parse'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<RoutesOutput> {
    const {
      allPaths,
      allFetchCalls: parseFetchCalls,
      allFetchWrapperDefs,
      allFetchWrapperCalls,
      allExtractedRoutes,
      allDecoratorRoutes,
      routeHandlerSymbols,
      selectedRoutes,
      mountedRouteCollisions,
    } = getPhaseOutput<ParseOutput>(deps, 'parse');

    // Local copy — routes phase must not mutate upstream ParseOutput
    const allFetchCalls = [...parseFetchCalls];

    const routeRegistry = new Map<string, RouteEntry>();
    /**
     * Registry keys written straight from the file list below, never through
     * `addRoute`. `resolveRouteHandlerSymbols` walks only `extractedRoutes` and
     * `decoratorRoutes`, so it never sees these URLs and its `claimed` set never
     * contains them — which means a handler stamped on one of these keys was
     * resolved for a DIFFERENT route.
     *
     * That is reachable, and it fabricates rather than omits (#3049). A
     * method-agnostic route (`@All`, a Django function view, a verb-less
     * dispatch guard) keys by URL alone via `routeNodeKey`, so it collides with
     * a file-convention route at the same URL. It claims the key unopposed in
     * `claim()`, then loses first-writer-wins here in `addRoute` and is dropped
     * as a duplicate — and without this guard the surviving file-convention node
     * would read that handler and present another application's controller
     * method as its own. `api_impact` is documented to be run BEFORE editing a
     * route handler, so it would answer with a handler from the wrong app.
     *
     * Dropping the losing route is a separate and deliberate consequence of
     * URL-only identity; this only stops the false attribution.
     *
     * Membership is recorded AT the pre-seeding `set`, mirroring `claim()` in
     * call-processor.ts, which writes `claimed` and its result map together
     * rather than re-deriving either by rescanning. Identifying pre-seeded
     * entries by matching `entry.source` against a list of source strings would
     * spell them a second time, away from the sites that produce them — and a
     * fourth pre-seeded source added later would then reopen #3049 in silence.
     * `addRoute` deliberately does NOT record here: its routes ARE
     * handler-resolved, so suppressing them would widen the guard into a bug of
     * its own.
     *
     * Each `add` below sits inside its own `!routeRegistry.has(key)` gate, as
     * every `routeRegistry.set` in this phase does: the map is write-once per
     * key, so a losing candidate cannot record a key it did not claim and no
     * later writer can take a recorded key away. Key-membership is therefore
     * equivalent to source-matching by construction — pre-seeded routes carry no
     * verb and `routeNodeKey(undefined, url) === url` — which is why the
     * two-candidates-one-URL case needs no fixture to settle it.
     */
    const preSeededKeys = new Set<string>();

    // Detect Expo Router app/ roots vs Next.js app/ roots (monorepo-safe)
    const expoAppRoots = new Set<string>();
    const nextjsAppRoots = new Set<string>();
    const expoAppPaths = new Set<string>();
    for (const p of allPaths) {
      const norm = p.replace(/\\/g, '/');
      const appIdx = norm.lastIndexOf('app/');
      if (appIdx < 0) continue;
      const root = norm.slice(0, appIdx + 4);
      if (/\/_layout\.(tsx?|jsx?)$/.test(norm)) expoAppRoots.add(root);
      if (/\/page\.(tsx?|jsx?)$/.test(norm)) nextjsAppRoots.add(root);
    }
    for (const root of nextjsAppRoots) expoAppRoots.delete(root);
    if (expoAppRoots.size > 0) {
      for (const p of allPaths) {
        const norm = p.replace(/\\/g, '/');
        const appIdx = norm.lastIndexOf('app/');
        if (appIdx >= 0 && expoAppRoots.has(norm.slice(0, appIdx + 4))) expoAppPaths.add(p);
      }
    }

    // One writer for every pre-seeded route, so recording membership cannot be
    // forgotten. Inlining `has` / `set` / `add` at each site made the invariant
    // a convention three call sites had to remember — and a fourth source that
    // forgot the `add` would reopen #3049 exactly as silently as the source-set
    // it replaced. This is the shape `claim()` in call-processor.ts uses for the
    // same reason: one helper writes the collection and its key set together.
    const preSeed = (url: string, entry: Omit<RouteEntry, 'url'>): boolean => {
      if (routeRegistry.has(url)) return false;
      routeRegistry.set(url, { ...entry, url });
      preSeededKeys.add(url);
      return true;
    };

    for (const p of allPaths) {
      if (expoAppPaths.has(p)) {
        const expoURL = expoFileToRouteURL(p);
        if (expoURL && preSeed(expoURL, { filePath: p, source: 'expo-filesystem-route' })) {
          continue;
        }
      }
      const nextjsURL = nextjsFileToRouteURL(p);
      if (nextjsURL && preSeed(nextjsURL, { filePath: p, source: 'nextjs-filesystem-route' })) {
        continue;
      }
      if (p.endsWith('.php')) {
        const phpURL = phpFileToRouteURL(p);
        if (phpURL) preSeed(phpURL, { filePath: p, source: 'php-file-route' });
      }
    }

    let duplicateRoutes = 0;
    const namedRouteRegistry = new Map<string, string>();
    // Routes are keyed by their `(method, url)` identity (#2289): a same-URL
    // multi-verb pair (`GET /x` + `POST /x`) is two entries, not one. Method-less
    // / wildcard routes key by URL (see `routeNodeKey`), so filesystem/resource
    // routes stay byte-identical. A true duplicate (same method AND url) is still
    // dropped.
    const addRoute = (url: string, entry: Omit<RouteEntry, 'url'>) => {
      const key = routeNodeKey(entry.method, url);
      if (routeRegistry.has(key)) {
        duplicateRoutes++;
        return;
      }
      routeRegistry.set(key, { ...entry, url });
    };
    for (const route of allExtractedRoutes) {
      if (route.routePath == null) continue;
      const routeUrl = normalizeExtractedRoutePath(route.routePath, route.prefix);
      if (!selectedRoutes || selectedRoutes.has(route)) {
        addRoute(routeUrl, {
          filePath: route.filePath,
          source: 'framework-route',
          method: normalizeRouteMethod(route.httpMethod),
        });
      }
      // Losing declarations may still provide distinct named aliases.
      if (route.routeName && !namedRouteRegistry.has(route.routeName)) {
        namedRouteRegistry.set(route.routeName, routeUrl);
      }
    }
    // A dispatch-guard route observed WITHOUT a verb is dropped when the same
    // URL is claimed WITH one anywhere in the repo — the split route-table
    // idiom, which no single file can reconcile. Framework routes are untouched;
    // their verb-less form is a declaration, not a weaker observation.
    for (const dr of reconcileDispatchGuardRoutes(allDecoratorRoutes)) {
      if (selectedRoutes && !selectedRoutes.has(dr)) continue;
      const url = normalizeExtractedRoutePath(dr.routePath, dr.prefix ?? null);
      const method = normalizeRouteMethod(dr.httpMethod);
      const routeKey = routeNodeKey(method, url);
      // A data-table entry is only a provider route once its static handler has
      // been proven. Other route sources retain their historical fallback.
      if (dr.source === DATA_ROUTE_TABLE_SOURCE && !routeHandlerSymbols.has(routeKey)) continue;
      const { headOrder }: FrameworkRoute = dr;
      addRoute(url, {
        filePath: dr.filePath,
        // A route extracted from a file's own AST is usually a decorator; a
        // dispatch guard is the same transport with different provenance, and
        // says so (`ExtractedDecoratorRoute.source`).
        source: dr.source ?? `decorator-${dr.decoratorName}`,
        method,
        ...(headOrder && { headOrder }),
        ...(dr.handlerRange === undefined
          ? {}
          : { handlerFilePath: dr.handlerFilePath ?? dr.filePath, handlerRange: dr.handlerRange }),
        ...(dr.unmountedPrefix === undefined
          ? {}
          : { unmountedUrl: normalizeExtractedRoutePath(dr.routePath, dr.unmountedPrefix) }),
      });
    }

    let handlerContents: Map<string, string> | undefined;
    if (routeRegistry.size > 0) {
      // Resolve once so content attribution, the route stamp, and the edge use
      // the same live graph node. Pre-seeded routes never own handler symbols.
      const routes = [...routeRegistry].map(([routeKey, entry]) => {
        const id = preSeededKeys.has(routeKey) ? undefined : routeHandlerSymbols.get(routeKey);
        const node = id ? ctx.graph.getNode(id) : undefined;
        const handlerSymbol = id && node ? { id, node } : undefined;
        const resolvedPath =
          entry.source === DATA_ROUTE_TABLE_SOURCE
            ? handlerSymbol?.node.properties.filePath
            : undefined;
        const handlerPath = typeof resolvedPath === 'string' ? resolvedPath : entry.filePath;
        return { routeKey, entry, handlerSymbol, handlerPath };
      });
      const handlerPaths = new Set<string>();
      const routeCountByPath = new Map<string, number>();
      for (const { handlerPath, entry } of routes) {
        handlerPaths.add(handlerPath);
        if (entry.handlerFilePath !== undefined) handlerPaths.add(entry.handlerFilePath);
        routeCountByPath.set(handlerPath, (routeCountByPath.get(handlerPath) ?? 0) + 1);
      }
      handlerContents = await readFileContents(ctx.repoPath, [...handlerPaths]);

      const linesByPath = new Map<string, string[] | undefined>();
      const linesFor = (filePath: string) =>
        readOnce(linesByPath, filePath, () => handlerContents?.get(filePath)?.split(/\r?\n/));
      const shapes = new Map<string, ReturnType<typeof extractResponseShapes>>();
      const phpShapes = new Map<string, ReturnType<typeof extractResponseShapes>>();
      const middlewareChains = new Map<string, string[] | undefined>();

      for (const { routeKey, entry, handlerSymbol, handlerPath } of routes) {
        const { source: routeSource, method: routeMethod, url } = entry;
        const content = handlerContents.get(handlerPath);
        const handlerSymbolId = handlerSymbol?.id;
        const dataRoute = entry.source === DATA_ROUTE_TABLE_SOURCE;
        const symbolContent = () =>
          handlerSymbolContent(linesFor(handlerPath), handlerSymbol?.node);
        const analysisContent = () => (dataRoute && content ? symbolContent() : content);
        const analysisKey = JSON.stringify([
          handlerPath,
          dataRoute,
          dataRoute ? handlerSymbolId : null,
        ]);
        // A table entry's middleware is function-scoped. Other routes use their own
        // file's middleware even when they inherit the handler from another file.
        const middleware = readOnce(middlewareChains, analysisKey, () => {
          const text = analysisContent();
          return text ? extractMiddlewareChain(text)?.chain : undefined;
        });

        const ownMethod =
          handlerSymbol?.node.properties.filePath === handlerPath &&
          (routeCountByPath.get(handlerPath) ?? 0) > 1;
        const base = entry.handlerFilePath;
        const span = entry.handlerRange;
        // Reuse a response shape only for the same source selection and parser.
        // A shared base method can be mounted under many controller prefixes.
        const shapeKey =
          base !== undefined && span !== undefined
            ? JSON.stringify([base, span.startLine, span.startCol, span.endLine, span.endCol])
            : JSON.stringify([analysisKey, ownMethod ? handlerSymbolId : null]);
        const shapesFor = (cache: typeof shapes, extract: typeof extractResponseShapes) =>
          readOnce(cache, shapeKey, () => {
            let text;
            if (base !== undefined && span !== undefined) text = rangeContent(linesFor(base), span);
            else if (content && ownMethod && !dataRoute) text = symbolContent() ?? content;
            else text = analysisContent();
            return text ? extract(text) : {};
          });
        const { responseKeys, errorKeys } = handlerPath.endsWith('.php')
          ? shapesFor(phpShapes, extractPHPResponseShapes)
          : shapesFor(shapes, extractResponseShapes);

        const routeNodeId = generateId('Route', routeKey);
        ctx.graph.addNode({
          id: routeNodeId,
          label: 'Route',
          properties: {
            name: url,
            filePath: handlerPath,
            ...(routeMethod ? { method: routeMethod } : {}),
            ...(handlerSymbolId ? { handlerSymbolId } : {}),
            ...(responseKeys ? { responseKeys: [...responseKeys] } : {}),
            ...(errorKeys ? { errorKeys: [...errorKeys] } : {}),
            ...(middleware && middleware.length > 0 ? { middleware: [...middleware] } : {}),
          },
        });

        linkRouteOwner(ctx.graph, routeNodeId, handlerPath, handlerSymbolId, routeSource);
      }
      linkOtherMountOwners(ctx.graph, mountedRouteCollisions, selectedRoutes, preSeededKeys);

      if (isDev) {
        logger.info(
          `🗺️ Route registry: ${routeRegistry.size} routes${duplicateRoutes > 0 ? ` (${duplicateRoutes} duplicate URLs skipped)` : ''}`,
        );
      }
    }

    // ── Link Next.js project-level middleware.ts / proxy.ts to routes ──
    if (routeRegistry.size > 0) {
      const nextjsRouteFiles = [...routeRegistry.values()]
        .filter((entry) => entry.source === 'nextjs-filesystem-route')
        .map((entry) => entry.filePath);
      const middlewareCandidates = findNextjsMiddlewareFiles(allPaths, nextjsRouteFiles);
      if (middlewareCandidates.length > 0) {
        const mwContents = await readFileContents(
          ctx.repoPath,
          middlewareCandidates.map((file) => file.path),
        );
        for (const { path: mwPath, convention } of middlewareCandidates) {
          const mwContent = mwContents.get(mwPath);
          if (mwContent === undefined) continue;
          const config = extractNextjsMiddlewareConfig(mwContent, convention);
          if (!config) continue;
          const mwLabel =
            config.wrappedFunctions.length > 0 ? config.wrappedFunctions : [config.exportedName];

          const compiled = config.matchers
            .map(compileMatcher)
            .filter((m): m is NonNullable<typeof m> => m !== null);

          let linkedCount = 0;
          for (const [routeKey, entry] of routeRegistry) {
            const matches =
              compiled.length === 0 ||
              compiled.some((cm) => compiledMatcherMatchesRoute(cm, entry.url));
            if (!matches) continue;

            const routeNodeId = generateId('Route', routeKey);
            const existing = ctx.graph.getNode(routeNodeId);
            if (!existing) continue;

            const currentMw = existing.properties.middleware ?? [];
            existing.properties.middleware = [
              ...mwLabel,
              ...currentMw.filter((m) => !mwLabel.includes(m)),
            ];
            linkedCount++;
          }
          if (isDev && linkedCount > 0) {
            logger.info(
              `🛡️ Linked ${mwPath} middleware [${mwLabel.join(', ')}] to ${linkedCount} routes`,
            );
          }
        }
      }
    }

    // Scan HTML/template files for safe static form/link/AJAX URL patterns.
    // Blade stays template-only here; it must not re-enter PHP provider paths.
    const htmlCandidates = allPaths.filter(isTemplateRouteCandidate);
    if (htmlCandidates.length > 0 && routeRegistry.size > 0) {
      const htmlContents = await readFileContents(ctx.repoPath, htmlCandidates);
      for (const [filePath, content] of htmlContents) {
        allFetchCalls.push(
          ...extractTemplateStaticFetchCalls(filePath, content, namedRouteRegistry),
        );
      }
    }

    // ── Extract Expo Router navigation patterns ──
    if (expoAppPaths.size > 0 && routeRegistry.size > 0) {
      const unreadExpoPaths = [...expoAppPaths].filter((p) => !handlerContents?.has(p));
      const extraContents =
        unreadExpoPaths.length > 0
          ? await readFileContents(ctx.repoPath, unreadExpoPaths)
          : new Map<string, string>();
      const allExpoContents = new Map([...(handlerContents ?? new Map()), ...extraContents]);
      for (const [filePath, content] of allExpoContents) {
        if (!expoAppPaths.has(filePath)) continue;
        for (const pattern of EXPO_NAV_PATTERNS) {
          pattern.lastIndex = 0;
          let match;
          while ((match = pattern.exec(content)) !== null) {
            const url = match[2] ?? match[1];
            if (url && url.startsWith('/')) {
              // 0-based like the AST sites, so the navigation call is attributed
              // to the component that contains it rather than to whatever spans
              // line 0.
              const lineNumber = content.slice(0, match.index).split('\n').length - 1;
              allFetchCalls.push({ filePath, fetchURL: url, lineNumber });
            }
          }
        }
      }
    }

    // Match AST candidates only after all wrapper definitions are known. The
    // provider captures each call's complete callee and first argument during
    // parsing; no source reread, reparse, or type-argument scanning is needed.
    // Configured names also cover wrappers built on axios/custom clients.
    const configuredWrappers = (ctx.options?.fetchWrappers ?? []).filter(
      (n): n is string => typeof n === 'string' && n.trim().length > 0,
    );
    // A direct request through a base constant is also read under its base
    // path. Both readings are one request: they share a site. The reading
    // under the base names it, `<name>=<path>`, for the edge it links.
    let sites = 0;
    if (routeRegistry.size > 0) {
      const direct = allFetchCalls.length;
      for (let i = 0; i < direct; i++) {
        const based = readingUnderBase(allFetchCalls[i]);
        if (!based) continue;
        allFetchCalls[i] = { ...allFetchCalls[i], site: sites++ };
        allFetchCalls.push({ ...allFetchCalls[i], ...based });
      }
    }

    // The index is only worth building when a candidate call can match a route.
    const wrapperCalls = allFetchWrapperCalls ?? [];
    const unprovenCalls: ExtractedFetchCall[] = [];
    if (routeRegistry.size > 0 && wrapperCalls.length > 0) {
      const wrappers = buildFetchWrapperIndex(allFetchWrapperDefs ?? [], configuredWrappers);
      for (const call of wrapperCalls) {
        // A wrapper transforms what it is given, so it is given both readings.
        const based = readingUnderBase(call);
        const readings = based ? [call, { ...call, fetchURL: based.fetchURL }] : [call];
        const [written, underBase = []] = readings.map((reading) =>
          wrappers.readingsForCall(reading),
        );
        if (written.length + underBase.length === 0 && !wrappers.isWrapperCall(call))
          unprovenCalls.push(...readings);
        const requests = requestsOfWrapperCall(
          written,
          underBase,
          () => sites++,
          based?.underBase ?? '',
        );
        const httpMethod =
          call.optionsCall === 'wrapper'
            ? (wrappers.methodForCall(call) ?? call.httpMethod)
            : (call.httpMethod ?? wrappers.methodForCall(call));
        for (const { fetchURL, ...reading } of requests)
          allFetchCalls.push({ ...forwardedRequest(call, fetchURL, httpMethod), ...reading });
      }
    }

    // Collect all verbs at each URL so a request can rank compatible routes together.
    const routeUrlToKeys = new Map<string, string[]>();
    const headFallbackKeys = new Map<string, FrameworkRoute['headOrder']>();
    for (const [routeKey, entry] of routeRegistry) {
      const existing = routeUrlToKeys.get(entry.url);
      if (existing) existing.push(routeKey);
      else routeUrlToKeys.set(entry.url, [routeKey]);
      if (entry.method === 'HEAD' || (entry.method === 'GET' && servesHeadViaGet(entry.source)))
        headFallbackKeys.set(routeKey, entry.headOrder);
    }
    const mounts = mountedFetchRoutes(
      routeRegistry,
      routeUrlToKeys,
      preSeededKeys,
      mountedRouteCollisions,
    );
    if (unprovenCalls.length > 0) {
      markUnverifiedConsumers(
        ctx.graph,
        routeUrlToKeys,
        allFetchCalls,
        unprovenCalls,
        mounts,
        headFallbackKeys,
      );
    }

    if (routeRegistry.size > 0 && allFetchCalls.length > 0) {
      const consumerPaths = [...new Set(allFetchCalls.map((c) => c.filePath))];
      const consumerContents = await readFileContents(ctx.repoPath, consumerPaths);

      processNextjsFetchRoutes(
        ctx.graph,
        allFetchCalls,
        routeUrlToKeys,
        consumerContents,
        mounts,
        headFallbackKeys,
      );
      if (isDev) {
        logger.info(
          `🔗 Processed ${allFetchCalls.length} fetch() calls against ${routeRegistry.size} routes`,
        );
      }
    }

    return { routeRegistry };
  },
};
