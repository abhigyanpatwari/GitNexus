/**
 * Route / fetch edge emission + exported-type-map helpers.
 *
 * The legacy call-resolution DAG that previously lived here (per-file type
 * inference → receiver inference → dispatch selection → MRO walk over the
 * legacy heritage map) was deleted in RING4-1 (#942): all languages now resolve
 * calls through the scope-resolution registry pipeline. What remains are the
 * language-agnostic edge emitters that are NOT part of call resolution:
 *
 *   - `processRoutesFromExtracted` — CALLS edges from framework routes
 *     (e.g. Laravel) to their controller methods.
 *   - `processNextjsFetchRoutes` / `extractConsumerAccessedKeys` — FETCHES edges
 *     from `fetch()` calls to Next.js Route nodes.
 *   - `buildExportedTypeMapFromGraph` — exported symbol → return/declared type
 *     map, consumed by the cross-file enrichment pass.
 */

import { KnowledgeGraph } from '../graph/types.js';
import type { SemanticModel, SymbolTableReader } from './model/index.js';
import { compareCodeUnits, generateId } from '../../lib/utils.js';
import { EdgeConfidence } from 'gitnexus-shared';
import type { ParsedImport, Range, SymbolDefinition } from 'gitnexus-shared';
import { yieldToEventLoop } from './utils/event-loop.js';
import type { ExtractedRoute, ExtractedFetchCall } from './workers/parse-worker.js';
import type { ExtractedDecoratorRoute } from './workers/parse-worker.js';
import type { LanguageProvider, RouteHookConfig } from './language-provider.js';
import { getProviderForFile } from './languages/index.js';
import { normalizeFetchURL, routeMatchScore, routeMatches } from './route-extractors/nextjs.js';
import {
  isTestRouteFile,
  normalizeExtractedRoutePath,
  normalizeRouteMethod,
  routeNodeKey,
} from './route-extractors/route-path.js';
import { extractReturnTypeName } from './type-extractors/shared.js';
import { DATA_ROUTE_TABLE_SOURCE } from './route-extractors/data-route-table.js';
import { reconcileDispatchGuardRoutes } from './route-extractors/dispatch-guard.js';
import { precedesOnStack } from './route-extractors/framework-route-paths.js';
import type { FrameworkRoute } from './route-extractors/framework-route-types.js';
import { toZeroBasedLine } from './utils/line-base.js';
import { EnclosingCallableIndex } from './enclosing-callable.js';

const MAX_EXPORTS_PER_FILE = 500;
const MAX_TYPE_NAME_LENGTH = 256;

/** Per-file resolved type bindings for exported symbols.
 *  Consumed by the cross-file re-resolution / enrichment pass. */
export type ExportedTypeMap = Map<string, Map<string, string>>;

interface RouteResolutionFile {
  readonly filePath: string;
  readonly parsedImports: readonly ParsedImport[];
  readonly localDefs: readonly SymbolDefinition[];
}

interface RouteHandlerResolutionContext {
  readonly files: readonly RouteResolutionFile[];
  readonly resolveImportTarget: (parsedImport: ParsedImport, fromFile: string) => string | null;
  /** Every file an import resolves to (an import may name a whole directory of files). */
  readonly resolveImportTargets?: (
    parsedImport: ParsedImport,
    fromFile: string,
  ) => readonly string[];
  /** The route file's `LanguageProvider.resolveRouteHandler`, when it defines one. */
  readonly providerRouteHandler?: (filePath: string) => LanguageProvider['resolveRouteHandler'];
  /** User route configuration forwarded to provider handler hooks. */
  readonly routeHookConfig?: RouteHookConfig;
  readonly isExportedSymbol: (nodeId: string) => boolean;
  /**
   * 0-based graph-node startLine, to tell same-name handlers of one file
   * apart: tRPC procedures, and a decorator route that names its `handlerRange`.
   */
  readonly nodeStartLine?: (nodeId: string) => number | undefined;
  /** 0-based graph-node startColumn, for two same-name handlers on one line. */
  readonly nodeStartColumn?: (nodeId: string) => number | undefined;
}

/** A shared graph id cannot distinguish separate ownerless method declarations. */
function ownerlessMethod(def: SymbolDefinition): boolean {
  return def.type === 'Method' && !def.ownerId;
}

/** Map each starting position of a same-name bucket to its one proven declaration.
 * Null permanently marks a collision, including distinct graph ids at the same position. */
function indexHandlerPositions(
  defs: readonly SymbolDefinition[],
  startLine: (id: string) => number | undefined,
  startColumn: (id: string) => number | undefined,
): Map<string, SymbolDefinition | null> {
  const positions = new Map<string, SymbolDefinition | null>();
  for (const def of defs) {
    const line = startLine(def.nodeId);
    const column = startColumn(def.nodeId);
    if (line === undefined || column === undefined) continue;
    const key = `${line}:${column}`;
    const previous = positions.get(key);
    if (previous === undefined) {
      positions.set(key, def);
    } else if (
      previous &&
      (previous.nodeId !== def.nodeId || ownerlessMethod(previous) || ownerlessMethod(def))
    ) {
      positions.set(key, null);
    }
  }
  return positions;
}

/** Same Function/Method gate as data-route resolution (`routeCallables`). */
function routeCallableDefs(defs: readonly SymbolDefinition[]): readonly SymbolDefinition[] {
  return defs.filter((def) => def.type === 'Function' || def.type === 'Method');
}

/**
 * Pick a same-file route handler from `lookupExactAll` hits.
 *
 * Graph nodes store 0-based `startLine`; `ExtractedRoute.lineNumber` is 1-based
 * (`i + 1` in the tRPC scanner). File-index lookup is not callable-only, so
 * drop Property/Variable/Const (and other non-callables) first. When several
 * callables share a name, prefer the unique def whose node startLine equals
 * `toZeroBasedLine(route.lineNumber)`. If that exact match is missing (common
 * when the arrow starts on the line after `.mutation(`), take the unique def
 * whose startLine is the nearest `>=` target. Zero or 2+ winners (or no line
 * reader) → `undefined` (fail-open).
 */
function pickSameFileHandler(
  defs: readonly SymbolDefinition[],
  route: { lineNumber: number },
  getStartLine?: (nodeId: string) => number | undefined,
): SymbolDefinition | undefined {
  defs = routeCallableDefs(defs);
  if (defs.length === 1) return defs[0];
  if (defs.length > 1 && getStartLine !== undefined) {
    const targetLine = toZeroBasedLine(route.lineNumber);
    const withLines = defs
      .map((def) => ({ def, startLine: Number(getStartLine(def.nodeId)) }))
      .filter((entry) => Number.isFinite(entry.startLine));
    const exact = withLines.filter((entry) => entry.startLine === targetLine);
    if (exact.length === 1) return exact[0].def;
    const atOrAfter = withLines.filter((entry) => entry.startLine >= targetLine);
    if (atOrAfter.length === 0) return undefined;
    const nearestLine = Math.min(...atOrAfter.map((entry) => entry.startLine));
    const nearest = atOrAfter.filter((entry) => entry.startLine === nearestLine);
    return nearest.length === 1 ? nearest[0].def : undefined;
  }
  return undefined;
}

/** Per same-file, same-name definition list (append-only in the symbol table),
 * the first definition of each node id, extended as the list grows, so N
 * same-named exports of one file cost one pass instead of N. */
const firstDefById = new WeakMap<
  readonly SymbolDefinition[],
  { indexed: number; readonly byId: Map<string, SymbolDefinition> }
>();

function definitionWithId(
  defs: readonly SymbolDefinition[],
  nodeId: string,
): SymbolDefinition | undefined {
  if (defs.length === 0) return undefined;
  let index = firstDefById.get(defs);
  if (index === undefined) firstDefById.set(defs, (index = { indexed: 0, byId: new Map() }));
  for (; index.indexed < defs.length; index.indexed++) {
    const def = defs[index.indexed]!;
    if (!index.byId.has(def.nodeId)) index.byId.set(def.nodeId, def);
  }
  return index.byId.get(nodeId);
}

/** Record one exported graph node into the incremental ExportedTypeMap. */
export const accumulateExportedTypesFromParsedNode = (
  result: ExportedTypeMap,
  node: { id: string; properties?: Record<string, unknown> },
  symbolTable: SymbolTableReader,
): void => {
  if (!node.properties?.isExported) return;
  if (!node.properties?.filePath || !node.properties?.name) return;
  const filePath = node.properties.filePath as string;
  const name = node.properties.name as string;
  if (!name || name.length > MAX_TYPE_NAME_LENGTH) return;
  const defs = symbolTable.lookupExactAll(filePath, name);
  const def = definitionWithId(defs, node.id) ?? defs[0];
  if (!def) return;
  const typeName = def.returnType ?? def.declaredType;
  if (!typeName || typeName.length > MAX_TYPE_NAME_LENGTH) return;
  const simpleType = extractReturnTypeName(typeName) ?? typeName;
  if (!simpleType) return;
  let fileExports = result.get(filePath);
  if (!fileExports) {
    fileExports = new Map();
    result.set(filePath, fileExports);
  }
  if (fileExports.size < MAX_EXPORTS_PER_FILE) {
    fileExports.set(name, simpleType);
  }
};

/** Build ExportedTypeMap from graph nodes — used for the worker path where the
 *  sequential TypeEnv is not available in the main thread. Collects
 *  returnType/declaredType from exported symbols with known types. */
export function buildExportedTypeMapFromGraph(
  graph: KnowledgeGraph,
  symbolTable: SymbolTableReader,
): ExportedTypeMap {
  const result: ExportedTypeMap = new Map();
  graph.forEachNode((node) => {
    accumulateExportedTypesFromParsedNode(result, node, symbolTable);
  });
  return result;
}

/**
 * Confidence for route → controller-method CALLS edges. Framework-route
 * controller references (e.g. `OrderController::class` in `routes/web.php`)
 * resolve by global class name, so this matches the legacy `global`-tier
 * confidence the tiered resolver previously assigned these edges.
 */
const ROUTE_EDGE_CONFIDENCE = EdgeConfidence.routeControllerCall;

function routeControllerMethodId(
  symbols: SymbolTableReader,
  controllerDef: SymbolDefinition,
  methodName: string,
  routeFile: string,
): string | undefined {
  const exact = symbols
    .lookupExactAll(controllerDef.filePath, methodName)
    .filter((def) => def.type === 'Method' && def.ownerId === controllerDef.nodeId);
  if (exact.length === 1) return exact[0].nodeId;
  const fold = getProviderForFile(routeFile)?.normalizeRouteMethodName;
  if (!fold) return;
  return symbols.lookupExactUniqueCaseInsensitive(
    controllerDef.filePath,
    methodName,
    controllerDef.nodeId,
    fold,
  )?.nodeId;
}

/**
 * Prefer the exact qualified class. For indexes with only short names, a
 * unique candidate or a unique matching directory suffix can disambiguate it.
 */
function resolveControllerByQualifiedName(
  model: SemanticModel,
  fqn: string,
): SymbolDefinition | undefined {
  const direct = model.types.lookupClassByQualifiedName(fqn);
  if (direct.length === 1) return direct[0];

  const fqnSegments = fqn.split('.');
  const shortName = fqnSegments[fqnSegments.length - 1];
  if (!shortName) return undefined;

  const candidates = model.types.lookupClassByName(shortName);
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) return undefined;

  let best: SymbolDefinition | undefined;
  let bestScore = 0;
  let tie = false;
  for (const candidate of candidates) {
    // Compare the FQN's namespace tail against the file path's directory tail
    // (PSR-4: `App\Admin\OrderController` ↔ `app/Admin/OrderController.php`).
    // Split on `/` (a path separator normalizeQualifiedName does not touch).
    const fileBase = candidate.filePath.replace(/\.[^./]+$/, '');
    const fileSegments = fileBase.split('/').filter((s) => s.length > 0);
    let score = 0;
    while (
      score < fqnSegments.length &&
      score < fileSegments.length &&
      fqnSegments[fqnSegments.length - 1 - score].toLowerCase() ===
        fileSegments[fileSegments.length - 1 - score].toLowerCase()
    ) {
      score++;
    }
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
      tie = false;
    } else if (score === bestScore) {
      tie = true;
    }
  }
  // Need the class name + at least one namespace segment to disambiguate, and a
  // single unambiguous winner.
  return bestScore >= 2 && !tie ? best : undefined;
}

/**
 * Link extracted routes to handlers independently of call resolution.
 * Resolved methods reach the process-trace confidence threshold. Guessed
 * methods intentionally stay below it.
 */
export const processRoutesFromExtracted = async (
  graph: KnowledgeGraph,
  extractedRoutes: ExtractedRoute[],
  model: SemanticModel,
  onProgress?: (current: number, total: number) => void,
) => {
  for (let i = 0; i < extractedRoutes.length; i++) {
    const route = extractedRoutes[i];
    if (i % 50 === 0) {
      onProgress?.(i, extractedRoutes.length);
      await yieldToEventLoop();
    }

    if (!route.methodName) continue;

    // tRPC routes carry NO controller: a router is an object binding, not a
    // class, so the extractor leaves controllerName unset and names the
    // handler from the callback identifier when present, otherwise from its
    // object-literal key. Bind the same-file symbol directly.
    // No unique match → skip, fail-open. Laravel routes always set
    // controllerName and Django routes leave methodName null, so this
    // branch is tRPC-only by construction — the laravel guessed-method
    // fallback below never sees a controller-less route.
    if (!route.controllerName) {
      const handler = pickSameFileHandler(
        model.symbols.lookupExactAll(route.filePath, route.methodName),
        route,
        (id) => graph.getNode(id)?.properties.startLine as number | undefined,
      );
      if (!handler) continue;
      const sourceId = generateId('File', route.filePath);
      const relId = generateId('CALLS', sourceId + ':route->' + handler.nodeId);
      graph.addRelationship({
        id: relId,
        sourceId,
        targetId: handler.nodeId,
        type: 'CALLS',
        confidence: ROUTE_EDGE_CONFIDENCE,
        reason: 'trpc-route',
      });
      continue;
    }

    let controllerDef: SymbolDefinition | undefined;
    if (route.controllerQualifiedName) {
      controllerDef = resolveControllerByQualifiedName(model, route.controllerQualifiedName);
    }
    if (!controllerDef) {
      const controllerDefs = model.types.lookupClassByName(route.controllerName);
      if (controllerDefs.length !== 1) continue;
      controllerDef = controllerDefs[0];
    }

    const confidence = ROUTE_EDGE_CONFIDENCE;

    const methodId = routeControllerMethodId(
      model.symbols,
      controllerDef,
      route.methodName,
      route.filePath,
    );
    const sourceId = generateId('File', route.filePath);

    if (!methodId) {
      const guessedId = generateId('Method', `${controllerDef.filePath}:${route.methodName}`);
      const relId = generateId('CALLS', `${sourceId}:route->${guessedId}`);
      graph.addRelationship({
        id: relId,
        sourceId,
        targetId: guessedId,
        type: 'CALLS',
        confidence: confidence * EdgeConfidence.guessedRouteMethodMultiplier,
        reason: 'laravel-route',
      });
      continue;
    }

    const relId = generateId('CALLS', `${sourceId}:route->${methodId}`);
    graph.addRelationship({
      id: relId,
      sourceId,
      targetId: methodId,
      type: 'CALLS',
      confidence,
      reason: 'laravel-route',
    });
  }

  onProgress?.(extractedRoutes.length, extractedRoutes.length);
};

type RouteDeclaration = ExtractedRoute | ExtractedDecoratorRoute;

interface RouteOwner {
  route: RouteDeclaration;
  symbolId?: string;
}

/** A relocated declaration and a pre-existing ordinary declaration on the same endpoint. */
export interface MountedRouteCollision {
  alias: string;
  ordinary: RouteOwner;
  mounted: RouteOwner;
}

function unmountedUrl(route: RouteDeclaration): string | undefined {
  return 'unmountedPrefix' in route && route.unmountedPrefix !== undefined
    ? normalizeExtractedRoutePath(route.routePath, route.unmountedPrefix)
    : undefined;
}

/** Preserve each declaration's first winner at the resolver's existing precedence. */
function rememberMountedCollision(
  collisions: Map<string, MountedRouteCollision>,
  key: string,
  previous: RouteOwner,
  next: RouteOwner,
): void {
  const previousTest = isTestRouteFile(previous.route.filePath);
  if (previousTest !== isTestRouteFile(next.route.filePath)) {
    // A production winner supersedes both previously selected test owners.
    if (previousTest) collisions.delete(key);
    return;
  }
  if (collisions.has(key)) return;
  const first = unmountedUrl(previous.route);
  const second = unmountedUrl(next.route);
  if (first !== undefined && second === undefined)
    collisions.set(key, { alias: first, ordinary: next, mounted: previous });
  if (second !== undefined && first === undefined)
    collisions.set(key, { alias: second, ordinary: previous, mounted: next });
}

function mountedCollisionRecorder(
  routes: readonly ExtractedDecoratorRoute[],
  collisions?: Map<string, MountedRouteCollision>,
) {
  if (!collisions || !routes.some((route) => route.unmountedPrefix !== undefined)) return;
  return (key: string, previous: RouteOwner, next: RouteOwner) =>
    rememberMountedCollision(collisions, key, previous, next);
}

/** Compare declarations only after the verb and served URL agree. */
function preferRouteClaim(previous: RouteDeclaration, next: RouteDeclaration): boolean {
  const previousTest = isTestRouteFile(previous.filePath);
  if (previousTest !== isTestRouteFile(next.filePath)) return previousTest;
  if (!('decoratorName' in previous) || !('decoratorName' in next)) return false;

  // A saved builder reserves its slot before the calls that add its handlers.
  if (precedesOnStack(next, previous)) return true;

  // Imported handlers can arrive first. A local method takes only the
  // overlapping versions of the inherited declaration.
  return (
    previous.handlerFilePath !== undefined &&
    next.handlerFilePath === undefined &&
    previous.filePath === next.filePath &&
    previous.prefix === next.prefix &&
    previous.routePath === next.routePath &&
    previous.decoratorName === next.decoratorName
  );
}

/**
 * Resolve each route's handler to a real symbol UID, keyed by the route's
 * `(method, url)` identity (`routeNodeKey` — the same key the routes phase uses
 * for the `Route` node). This is the Part 2 (#2138) groundwork that lets
 * `HttpRouteExtractor.extractProvidersGraph` read the handler symbol from the
 * graph instead of re-parsing source via `getDetections()`.
 *
 * Two route shapes, one resolution target — `(filePath, name) → nodeId`:
 *   - Laravel framework routes (`ExtractedRoute`) carry `controllerName` +
 *     `methodName`; resolve the controller (qualified-first) then the method in
 *     the controller's own file (mirrors `processRoutesFromExtracted`).
 *   - Decorator routes (`ExtractedDecoratorRoute`, e.g. Spring/FastAPI) carry
 *     `handlerName` (the decorated method, captured at extraction); resolve it
 *     directly in the route's own file.
 *
 * Production declarations take precedence over test declarations. Within a
 * tier the first declaration wins unless registration order or a local
 * override takes precedence. The selected declaration reserves its key **even when its
 * handler is unresolvable**, so a losing route can never donate its handler.
 * When supplied, `selectedRoutes` receives the admitted winners for the routes
 * phase, keeping node provenance and handler provenance identical.
 * Keying is `routeNodeKey(method, url)` (#2289): a
 * same-URL multi-verb pair (`GET /x` + `POST /x`) resolves two handlers, one per
 * node; method-less / wildcard routes key by URL alone, byte-identical to the
 * pre-#2289 behavior. Routes whose handler cannot be *uniquely* resolved (no
 * name, zero matches, or an ambiguous same-name match) carry no
 * `handlerSymbolId`; the extractor then falls back to source scan for that route
 * (fail-open, no regression, never a wrong handler). A decorator route that
 * names the range of its handler's declaration (`handlerRange`) settles a
 * same-name match with it: the definition starting at that position, or none.
 */
export function resolveRouteHandlerSymbols(
  model: SemanticModel,
  extractedRoutes: readonly ExtractedRoute[],
  decoratorRoutes: readonly ExtractedDecoratorRoute[],
  routeContext?: RouteHandlerResolutionContext,
  selectedRoutes?: Set<ExtractedRoute | ExtractedDecoratorRoute>,
  mountedCollisions?: Map<string, MountedRouteCollision>,
): Map<string, string> {
  const out = new Map<string, string>();
  const claimed = new Map<string, ExtractedRoute | ExtractedDecoratorRoute>();
  const admittedDecoratorRoutes = reconcileDispatchGuardRoutes(decoratorRoutes);
  const recordMountedCollision = mountedCollisionRecorder(
    admittedDecoratorRoutes,
    mountedCollisions,
  );

  const uniqueById = (defs: readonly SymbolDefinition[]): SymbolDefinition | undefined => {
    const byId = new Map(defs.map((def) => [def.nodeId, def]));
    return byId.size === 1 ? byId.values().next().value : undefined;
  };

  // The one definition that starts where `range` does. Two methods of one
  // name can share a line, never a position. Graph nodes store a 0-based
  // `startLine`; a `Range` line is 1-based. No position reader, or no
  // definition at that position → undefined: the nearest one is another
  // declaration.
  // lookupExactAll returns the bucket itself. The graph and its symbols are fixed
  // during this invocation; a subsequent resolution gets a fresh cache.
  const handlerPositions = new Map<
    readonly SymbolDefinition[],
    Map<string, SymbolDefinition | null>
  >();
  const declaredAt = (defs: readonly SymbolDefinition[], range: Range): string | undefined => {
    const startLine = routeContext?.nodeStartLine;
    const startColumn = routeContext?.nodeStartColumn;
    if (startLine === undefined || startColumn === undefined) return undefined;
    let positions = handlerPositions.get(defs);
    if (!positions) {
      positions = indexHandlerPositions(defs, startLine, startColumn);
      handlerPositions.set(defs, positions);
    }
    return positions.get(`${toZeroBasedLine(range.startLine)}:${range.startCol}`)?.nodeId;
  };

  const routeCallables = (defs: readonly SymbolDefinition[]): readonly SymbolDefinition[] =>
    routeCallableDefs(defs);

  const exportedRouteCallables = (
    defs: readonly SymbolDefinition[],
  ): readonly SymbolDefinition[] =>
    routeContext === undefined
      ? []
      : routeCallables(defs).filter((def) => routeContext.isExportedSymbol(def.nodeId));

  const filesByPath = new Map(routeContext?.files.map((file) => [file.filePath, file]) ?? []);

  const uniqueImport = (filePath: string, localName: string): ParsedImport | undefined => {
    const matches = (filesByPath.get(filePath)?.parsedImports ?? []).filter(
      (parsedImport) =>
        'localName' in parsedImport &&
        parsedImport.localName === localName &&
        parsedImport.kind !== 'dynamic-unresolved',
    );
    return matches.length === 1 ? matches[0] : undefined;
  };

  const importedTarget = (
    filePath: string,
    localName: string,
  ): { parsedImport: ParsedImport; targetFile: string } | undefined => {
    if (routeContext === undefined) return undefined;
    const parsedImport = uniqueImport(filePath, localName);
    if (parsedImport === undefined) return undefined;
    const targetFile = routeContext.resolveImportTarget(parsedImport, filePath);
    return targetFile === null ? undefined : { parsedImport, targetFile };
  };

  const resolveDataRouteHandler = (filePath: string, designator: string): string | undefined => {
    const parts = designator.split('.');
    if (parts.length === 1) {
      const local = uniqueById(routeCallables(model.symbols.lookupExactAll(filePath, designator)));
      if (local !== undefined) return local.nodeId;

      const imported = importedTarget(filePath, designator);
      if (
        imported === undefined ||
        imported.parsedImport.kind === 'namespace' ||
        imported.parsedImport.kind === 'wildcard' ||
        !('importedName' in imported.parsedImport)
      ) {
        return undefined;
      }
      if (imported.parsedImport.importedName === 'default') {
        // ParsedFile does not carry explicit default-export provenance. Fail
        // closed rather than infer an unrelated named export from the module.
        return undefined;
      }
      return uniqueById(
        exportedRouteCallables(
          model.symbols.lookupExactAll(imported.targetFile, imported.parsedImport.importedName),
        ),
      )?.nodeId;
    }
    if (parts.length !== 2) return undefined;

    const [receiver, member] = parts;
    const localOwner = uniqueById(model.symbols.lookupExactAll(filePath, receiver));
    if (localOwner !== undefined) {
      return uniqueById(model.methods.lookupAllByOwner(localOwner.nodeId, member))?.nodeId;
    }

    const imported = importedTarget(filePath, receiver);
    if (imported === undefined || imported.parsedImport.kind === 'wildcard') return undefined;
    if (imported.parsedImport.kind === 'namespace') {
      return uniqueById(
        exportedRouteCallables(model.symbols.lookupExactAll(imported.targetFile, member)),
      )?.nodeId;
    }
    if (!('importedName' in imported.parsedImport)) return undefined;
    if (imported.parsedImport.importedName === 'default') return undefined;
    const owner = uniqueById(
      model.symbols
        .lookupExactAll(imported.targetFile, imported.parsedImport.importedName)
        .filter((def) => routeContext?.isExportedSymbol(def.nodeId) === true),
    );
    return owner === undefined
      ? undefined
      : uniqueById(model.methods.lookupAllByOwner(owner.nodeId, member))?.nodeId;
  };

  const claim = (route: ExtractedRoute | ExtractedDecoratorRoute, symbolId: string | undefined) => {
    // An empty path is a valid, pathless mapping and normalizes to either `/`
    // or its class/router prefix. Only null means the extractor had no route.
    if (route.routePath === null) return;
    const url = normalizeExtractedRoutePath(route.routePath, route.prefix ?? null);
    const key = routeNodeKey(normalizeRouteMethod(route.httpMethod), url);
    const previous = claimed.get(key);
    if (previous) {
      recordMountedCollision?.(
        key,
        { route: previous, symbolId: out.get(key) },
        { route, symbolId },
      );
      if (!preferRouteClaim(previous, route)) return;
      selectedRoutes?.delete(previous);
    }
    claimed.set(key, route);
    selectedRoutes?.add(route);
    out.delete(key);
    if (symbolId) out.set(key, symbolId);
  };

  // Laravel framework routes — controller class + method name.
  for (const route of extractedRoutes) {
    // Match the routes phase's admission rule for extracted declarations.
    if (route.routePath == null) continue;
    let methodId: string | undefined;
    if (route.controllerName && route.methodName) {
      let controllerDef: SymbolDefinition | undefined;
      if (route.controllerQualifiedName) {
        controllerDef = resolveControllerByQualifiedName(model, route.controllerQualifiedName);
      }
      if (!controllerDef) {
        const controllerDefs = model.types.lookupClassByName(route.controllerName);
        if (controllerDefs.length === 1) controllerDef = controllerDefs[0];
      }
      if (controllerDef) {
        methodId = routeControllerMethodId(
          model.symbols,
          controllerDef,
          route.methodName,
          route.filePath,
        );
      }
    } else if (!route.controllerName && route.methodName) {
      methodId = pickSameFileHandler(
        model.symbols.lookupExactAll(route.filePath, route.methodName),
        route,
        routeContext?.nodeStartLine,
      )?.nodeId;
    }
    claim(route, methodId);
  }

  const dataHandlerByRoute = new Map<ExtractedDecoratorRoute, string>();
  const dataHandlersByIdentity = new Map<
    string,
    { handlers: Set<string>; hasUnresolved: boolean }
  >();
  const dataIdentity = (dr: ExtractedDecoratorRoute): string => {
    const url = normalizeExtractedRoutePath(dr.routePath, dr.prefix ?? null);
    return `${Number(isTestRouteFile(dr.filePath))}:${routeNodeKey(normalizeRouteMethod(dr.httpMethod), url)}`;
  };
  for (const dr of admittedDecoratorRoutes) {
    if (dr.source !== DATA_ROUTE_TABLE_SOURCE || !dr.handlerName || !dr.routePath) continue;
    const handlerId = resolveDataRouteHandler(dr.filePath, dr.handlerName);
    // Conflicting test handlers must not invalidate a production table.
    // Ambiguity is still rejected within each priority tier.
    const key = dataIdentity(dr);
    const state = dataHandlersByIdentity.get(key) ?? {
      handlers: new Set<string>(),
      hasUnresolved: false,
    };
    if (handlerId === undefined) {
      state.hasUnresolved = true;
    } else {
      dataHandlerByRoute.set(dr, handlerId);
      state.handlers.add(handlerId);
    }
    dataHandlersByIdentity.set(key, state);
  }

  // A language that resolves its own handlers sees only this seam: the
  // model, and the workspace files an import local name resolves to.
  const importTargetsFor = (fromFile: string, localName: string): readonly string[] => {
    const parsedImport = uniqueImport(fromFile, localName);
    if (parsedImport === undefined || routeContext?.resolveImportTargets === undefined) return [];
    return routeContext.resolveImportTargets(parsedImport, fromFile);
  };

  const providerContext = {
    model,
    importTargetsFor,
    routeHookConfig: routeContext?.routeHookConfig,
  };
  const decoratorHandlerId = (dr: ExtractedDecoratorRoute): string | undefined => {
    if (dr.source === DATA_ROUTE_TABLE_SOURCE) return dataHandlerByRoute.get(dr);
    const providerHandler = routeContext?.providerRouteHandler?.(dr.filePath);
    if (providerHandler) return providerHandler(dr, providerContext);
    if (!dr.handlerName) return undefined;
    // An inherited handler is declared in another file than the route's own,
    // where another class may declare a method of the same name.
    const defs = model.symbols.lookupExactAll(dr.handlerFilePath ?? dr.filePath, dr.handlerName);
    if (defs.length <= 1) return defs[0]?.nodeId;
    return dr.handlerRange === undefined ? undefined : declaredAt(defs, dr.handlerRange);
  };

  // Decorator routes (Spring / FastAPI / generic) — the decorated handler in
  // the route's own file, unless the route's language resolves its own
  // handlers. Data tables additionally suppress an identity when duplicate
  // entries resolve to different handlers: recording either one would invent a
  // single-winner dispatch that the loop does not prove.
  for (const dr of admittedDecoratorRoutes) {
    const handlerId = decoratorHandlerId(dr);
    // An unproven data-table entry never becomes a Route node, so it must not
    // reserve the identity and suppress a later, valid framework declaration.
    if (dr.source === DATA_ROUTE_TABLE_SOURCE && handlerId === undefined) continue;
    if (dr.source === DATA_ROUTE_TABLE_SOURCE && dr.routePath) {
      const state = dataHandlersByIdentity.get(dataIdentity(dr));
      if (state === undefined || state.hasUnresolved || state.handlers.size !== 1) continue;
    }
    claim(dr, handlerId);
  }

  return out;
}

/** Common method names on response/data objects that are NOT property accesses */
// Properties/methods to ignore when extracting consumer accessed keys from `data.X` patterns.
// Avoids false positives from Fetch API, Array, Object, Promise, and DOM access on variables
// that happen to share names with response variables (data, result, response, etc.).
const RESPONSE_ACCESS_BLOCKLIST = new Set([
  // Fetch/Response API
  'json',
  'text',
  'blob',
  'arrayBuffer',
  'formData',
  'ok',
  'status',
  'headers',
  'clone',
  // Promise
  'then',
  'catch',
  'finally',
  // Array
  'map',
  'filter',
  'forEach',
  'reduce',
  'find',
  'some',
  'every',
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'slice',
  'concat',
  'join',
  'sort',
  'reverse',
  'includes',
  'indexOf',
  // Object
  'length',
  'toString',
  'valueOf',
  'keys',
  'values',
  'entries',
  // DOM methods — file-download patterns often reuse `data`/`response` variable names
  'appendChild',
  'removeChild',
  'insertBefore',
  'replaceChild',
  'replaceChildren',
  'createElement',
  'getElementById',
  'querySelector',
  'querySelectorAll',
  'setAttribute',
  'getAttribute',
  'removeAttribute',
  'hasAttribute',
  'addEventListener',
  'removeEventListener',
  'dispatchEvent',
  'classList',
  'className',
  'parentNode',
  'parentElement',
  'childNodes',
  'children',
  'nextSibling',
  'previousSibling',
  'firstChild',
  'lastChild',
  'click',
  'focus',
  'blur',
  'submit',
  'reset',
  'innerHTML',
  'outerHTML',
  'textContent',
  'innerText',
]);

/**
 * Extract property access keys from a consumer file's source code near fetch calls.
 *
 * Looks for destructuring (`const { data } = await res.json()`), property access
 * (`response.data`), and optional chaining (`data?.key`). Returns deduplicated
 * top-level property names accessed on the response. Scans the whole file, so
 * all accessed keys are attributed to each fetch — acceptable for regex-based
 * extraction.
 */
export const extractConsumerAccessedKeys = (content: string): string[] => {
  const keys = new Set<string>();

  // Pattern 1: Destructuring from .json() — const { key1, key2 } = await res.json()
  // Also matches: const { key1, key2 } = await (await fetch(...)).json()
  const destructurePattern =
    /(?:const|let|var)\s+\{([^}]+)\}\s*=\s*(?:await\s+)?(?:\w+\.json\s*\(\)|(?:await\s+)?(?:fetch|axios|got)\s*\([^)]*\)(?:\.then\s*\([^)]*\))?(?:\.json\s*\(\))?)/g;
  let match;
  while ((match = destructurePattern.exec(content)) !== null) {
    const destructuredBody = match[1];
    // Extract identifiers from destructuring, handling renamed bindings (key: alias)
    const keyPattern = /(\w+)\s*(?::\s*\w+)?/g;
    let keyMatch;
    while ((keyMatch = keyPattern.exec(destructuredBody)) !== null) {
      keys.add(keyMatch[1]);
    }
  }

  // Pattern 2: Destructuring from a data/result/response/json variable
  // e.g., const { items, total } = data; or const { error } = result;
  const dataVarDestructure =
    /(?:const|let|var)\s+\{([^}]+)\}\s*=\s*(?:data|result|response|json|body|res)\b/g;
  while ((match = dataVarDestructure.exec(content)) !== null) {
    const destructuredBody = match[1];
    const keyPattern = /(\w+)\s*(?::\s*\w+)?/g;
    let keyMatch;
    while ((keyMatch = keyPattern.exec(destructuredBody)) !== null) {
      keys.add(keyMatch[1]);
    }
  }

  // Pattern 3: Property access on common response variable names
  // Matches: data.key, response.key, result.key, json.key, body.key
  // Also matches optional chaining: data?.key
  const propAccessPattern = /\b(?:data|response|result|json|body|res)\s*(?:\?\.|\.)(\w+)/g;
  while ((match = propAccessPattern.exec(content)) !== null) {
    const key = match[1];
    // Skip common method calls that aren't property accesses
    if (!RESPONSE_ACCESS_BLOCKLIST.has(key)) {
      keys.add(key);
    }
  }

  return [...keys];
};

/** GET fallbacks, optionally carrying the order of both GET and HEAD registrations. */
export type HeadRoutes = ReadonlySet<string> | ReadonlyMap<string, FrameworkRoute['headOrder']>;

// A separate GET can end a HEAD request before a later HEAD registration runs.
// A shared builder occupies one slot, in which the explicit HEAD wins.
function firstHeadRegistration(keys: string[], registrations: HeadRoutes): string | undefined {
  if (!('get' in registrations)) return undefined;
  let first = keys[0];
  let order = registrations.get(first);
  if (!order) return undefined;
  for (const key of keys) {
    const next = registrations.get(key);
    if (next?.stack !== order.stack) return undefined;
    if (next.offset < order.offset || (next.offset === order.offset && key.startsWith('HEAD '))) {
      first = key;
      order = next;
    }
  }
  return first;
}

// Equivalent patterns can spell their parameters differently. Establish HEAD
// priority across all eligible patterns before ranking the request's URL.
function headChoices(
  normalized: string,
  routes: Map<string, string[]>,
  registrations: HeadRoutes,
  include?: (key: string) => boolean,
): ReadonlySet<string> | undefined {
  const matches: string[] = [];
  const acceptsHead = (key: string) => key.startsWith('HEAD ') || registrations.has(key);
  for (const [url, keys] of routes) {
    if (!keys.some(acceptsHead) || !routeMatches(normalized, url)) continue;
    for (const key of keys) {
      if (acceptsHead(key) && (!include || include(key))) matches.push(key);
    }
  }
  const explicit = matches.filter((key) => key.startsWith('HEAD '));
  if (!explicit.length) return undefined;
  const first = !normalized.includes('[param]') && firstHeadRegistration(matches, registrations);
  return new Set(first ? [first] : explicit);
}

/** A URL-only key serves every verb. */
function compatibleRouteKeys(
  keys: string[],
  method?: string,
  headFallbackKeys?: HeadRoutes,
): string[] {
  if (!method) return keys;
  return keys.filter(
    (key) =>
      key.startsWith('/') ||
      key.startsWith(method + ' ') ||
      (method === 'HEAD' && headFallbackKeys?.has(key)),
  );
}

/** A route served at this URL takes precedence over a mounted alias for the same method. */
function preferServedKeys(matching: string[], routeURL: string): string[] {
  if (matching.length < 2) return matching;
  const served = matching.filter((key) => routeKeyUrl(key) === routeURL);
  return served.length ? served : matching;
}

/**
 * The route node keys a normalized fetch URL links to. `[param]` matches any
 * route segment, so `/api/analyze/[param]` matches both `/api/analyze/upload`
 * and `/api/analyze/:jobId`: take the route whose segments match by kind most
 * often. A tie (`/api/[param]` against `/api/foo` and `/api/bar`) has no
 * evidence for either, so it links none.
 */
export const matchFetchRouteKeys = (
  normalized: string,
  routeUrlToKeys: Map<string, string[]>,
  httpMethod?: string,
  headFallbackKeys?: HeadRoutes,
  include?: (key: string) => boolean,
): string[] | undefined => {
  let best: string[] | undefined;
  let bestScore = -1;
  let tied = false;
  const heads =
    httpMethod === 'HEAD' && headFallbackKeys?.size
      ? headChoices(normalized, routeUrlToKeys, headFallbackKeys, include)
      : undefined;
  for (const [routeURL, routeKeys] of routeUrlToKeys) {
    const score = routeMatchScore(normalized, routeURL);
    if (score === undefined) continue;
    const matching = heads
      ? routeKeys.filter((key) => key.startsWith('/') || heads.has(key))
      : compatibleRouteKeys(routeKeys, httpMethod, headFallbackKeys);
    const eligible = preferServedKeys(matching, routeURL);
    const candidates = include ? eligible.filter(include) : eligible;
    if (!candidates.length) continue;
    tied = score === bestScore || (tied && score < bestScore);
    if (score > bestScore) [best, bestScore] = [candidates, score];
  }
  return tied ? undefined : best;
};

interface FetchEdgeEvidence {
  via: Set<string>;
  bases: Set<string>;
  needsSites: boolean;
  /** Each request identity, with the sends that made it: the readings of one send are one send. */
  requests: Map<string, Set<number | ExtractedFetchCall>>;
}

export interface MountedFetchRoutes {
  urls: Map<string, string[]>;
  methods: Map<string, string | undefined>;
  ordinary: ReadonlySet<string>;
}

function isOrdinaryRoute(key: string, mounts: MountedFetchRoutes): boolean {
  return !mounts.methods.has(key) || mounts.ordinary.has(key);
}

/** A relocated route needs a compatible request method and, when known, the actual base. */
export function requestRouteKeys(
  call: ExtractedFetchCall,
  normalized: string,
  served: Map<string, string[]>,
  mounts?: MountedFetchRoutes,
  headFallbackKeys?: HeadRoutes,
): string[] {
  const method = call.underBase ? underBaseMethod(call) : call.httpMethod;
  // Rank ordinary and mounted paths together when the request names its served URL.
  const hasBase = call.mountedFetchURL !== undefined || call.hasOmittedBase;
  if (!mounts || (method && (!hasBase || call.underBase)))
    return matchFetchRouteKeys(normalized, served, method, headFallbackKeys) ?? [];

  const ordinary =
    matchFetchRouteKeys(normalized, served, method, headFallbackKeys, (key) =>
      isOrdinaryRoute(key, mounts),
    ) ?? [];
  if (!method) return ordinary;

  // Only a known method can reach a relocated route through its actual base or an alias.
  const actual = call.mountedFetchURL;
  const path = actual === undefined ? normalized : actual && normalizeFetchURL(actual);
  if (!path) return ordinary;
  if (actual !== undefined && path === normalized)
    return matchFetchRouteKeys(path, served, method, headFallbackKeys) ?? [];
  // A known full URL competes with every served route, including exact paths
  // excluded from a mount. Only the winning mounted paths add a second reading.
  const isMounted = (key: string) => mounts.methods.has(key);
  const mounted =
    actual === undefined
      ? matchFetchRouteKeys(path, mounts.urls, method, headFallbackKeys, isMounted)
      : matchFetchRouteKeys(path, served, method, headFallbackKeys)?.filter(isMounted);
  return mounted ? [...new Set([...ordinary, ...mounted])] : ordinary;
}

/**
 * A request that reaches routes and links none still contributes to the file's historical
 * request count. A request under a base counts for a match of any kind, a method-mounted route
 * included, for the method it is sent with may be the one reason nothing links; a plain request
 * counts only for a compatible ordinary route.
 */
function matchesCountedRoute(
  call: ExtractedFetchCall,
  normalized: string,
  served: Map<string, string[]>,
  mounts?: MountedFetchRoutes,
  headFallbackKeys?: HeadRoutes,
): boolean {
  for (const [url, keys] of served) {
    if (!routeMatches(normalized, url)) continue;
    if (call.underBase !== undefined) return true;
    const ordinary = mounts ? keys.filter((key) => isOrdinaryRoute(key, mounts)) : keys;
    if (compatibleRouteKeys(ordinary, call.httpMethod, headFallbackKeys).length) return true;
  }
  return false;
}

/** The method a request under a base is known to use: the base's own reading, else the call's. */
function underBaseMethod(call: ExtractedFetchCall): string | undefined {
  return call.urlBase?.method ?? call.httpMethod;
}

/** The URL a route key names: `GET /x` and `POST /x` are two keys of the URL `/x`. */
function routeKeyUrl(key: string): string {
  return key.startsWith('/') ? key : key.slice(key.indexOf(' ') + 1);
}

function recordFetchSite(
  edge: FetchEdgeEvidence,
  call: ExtractedFetchCall,
  callable: string | undefined,
): void {
  const owner = callable?.includes('|') ? undefined : callable;
  if (owner !== undefined) edge.via.add(owner);
  if (call.requestSite) {
    const method = call.underBase ? underBaseMethod(call) : call.httpMethod;
    // The contract scanner cannot infer these client methods from a server URL,
    // even on an exact path. A GET handler can also receive a HEAD request.
    if (method === 'HEAD' || method === 'OPTIONS') edge.needsSites = true;
    const siteOwner = owner || (call.enclosingId === null ? '-' : '');
    const verb = method && /^[A-Z]+$/.test(method) ? method : '';
    const identity = `${call.requestSite}:${verb}:${siteOwner}`;
    // The readings of one send share its `site`; two sends of one URL from one wrapper at one
    // caller location differ by it, and a call that carries none is a send of its own.
    const sends = edge.requests.get(identity) ?? new Set<number | ExtractedFetchCall>();
    sends.add(call.site ?? call);
    edge.requests.set(identity, sends);
  }
  if (call.underBase !== undefined && !call.underBase.includes('|')) edge.bases.add(call.underBase);
}

function appendFetchSites(reason: string, edge: FetchEdgeEvidence): string {
  if (edge.needsSites || edge.bases.size > 0) {
    // One field per send, so the reader of the edge counts two sends of one URL as two requests.
    for (const request of [...edge.requests.keys()].sort(compareCodeUnits)) {
      reason += `|site:${request}`.repeat(edge.requests.get(request)?.size ?? 1);
    }
  }
  for (const base of [...edge.bases].sort(compareCodeUnits)) reason += `|base:${base}`;
  return reason;
}

/**
 * Create FETCHES edges from extracted fetch() calls to matching Route nodes.
 * When consumerContents is provided, extracts property access patterns from
 * consumer files and encodes them in the edge reason field.
 *
 * Known methods include transport defaults. Only requests with an unknown method
 * match every ordinary verb at a shared URL (#4569).
 * For relocated routes, the provider supplies the request method
 * and any known base so a new edge identifies a compatible route.
 *
 * The edge is file-level. Its reason also names the callables that hold the
 * request sites, one `|via:<id>` field each, under the same attribution as the
 * R3-6 sink set (the parser's enclosing callable, else the innermost span):
 * `api_impact` follows their CALLS edges one level up to list the callers of
 * the requesting function (#3644). A site outside any callable adds no field,
 * so a reason without attribution reads as before. An id that itself contains
 * the field separator cannot be carried and is left out rather than split.
 *
 * A request linked under the path its base constant holds adds one
 * `|base:<name>=<path>` field: the name its URL opens with and the path that
 * name holds, `|base:API_BASE=/api` for `${API_BASE}/users` linked to
 * `/api/users`. The route's path is then not the path the request is written
 * with, and the field lets a reader of the edge find that request in the file.
 * A base, a path differing from the route pattern, or a HEAD or OPTIONS request
 * lists its sends, one `|site:<row>:<column>:<method>:<owner>`
 * field each: a wrapper that sends one URL twice from one caller location lists
 * the field twice, and the readings of one send are one send.
 */
export const processNextjsFetchRoutes = (
  graph: KnowledgeGraph,
  fetchCalls: ExtractedFetchCall[],
  routeUrlToKeys: Map<string, string[]>, // routeURL → route node keys at that URL
  consumerContents?: Map<string, string>, // filePath → file content
  mounts?: MountedFetchRoutes,
  headFallbackKeys?: HeadRoutes,
) => {
  const matched: { call: ExtractedFetchCall; normalized: string; routeKeys: string[] }[] = [];
  // Pre-count how many route URLs each consumer file matches (for confidence
  // attribution). A call without a site counts once when it matches any URL —
  // independent of how many verbs share that URL — so the multi-fetch heuristic
  // is unchanged.
  //
  // The readings of one request share a `site`, and count by the URLs of the
  // routes they link, the ones the edges below are drawn to: once when they
  // link one URL (every verb served there is one), twice when they link two,
  // which leaves the accessed keys with two candidate routes as two requests
  // would. Readings that match routes and
  // link none, a tie or a method mismatch under a base, count once as a call
  // without a site does; readings that match no route count for nothing. A
  // reading under a base matches a route of any kind; any other reading
  // matches ordinary routes only, so a method-mounted route it does not reach
  // adds nothing (`matchesCountedRoute`). The order of the routes plays no part.
  const routeCountByFile = new Map<string, number>();
  const count = (filePath: string, requests: number) =>
    routeCountByFile.set(filePath, (routeCountByFile.get(filePath) ?? 0) + requests);
  const sites = new Map<number, { filePath: string; routes: Set<string> }>();
  for (const call of fetchCalls) {
    const normalized = normalizeFetchURL(call.fetchURL);
    if (!normalized) continue;
    const keys = requestRouteKeys(call, normalized, routeUrlToKeys, mounts, headFallbackKeys);
    if (keys.length) matched.push({ call, normalized, routeKeys: keys });
    if (
      !keys.length &&
      !matchesCountedRoute(call, normalized, routeUrlToKeys, mounts, headFallbackKeys)
    )
      continue;
    if (call.site === undefined) {
      count(call.filePath, 1);
      continue;
    }
    let site = sites.get(call.site);
    if (!site) {
      site = { filePath: call.filePath, routes: new Set() };
      sites.set(call.site, site);
    }
    // The keys of one URL are one per verb. A request counts by the URLs its readings link, not
    // by a verb's key: two verbs at one URL are one route to count, a relocated URL is another.
    for (const key of keys) site.routes.add(routeKeyUrl(key));
  }
  for (const { filePath, routes } of sites.values()) count(filePath, Math.max(routes.size, 1));

  const callables = new EnclosingCallableIndex(graph, new Set(fetchCalls.map((c) => c.filePath)));

  // One edge per (consumer file, route node), in first-seen order. Several
  // sites in one file for the same route share the edge, each contributing the
  // callable that contains it.
  const edges = new Map<
    string,
    FetchEdgeEvidence & { sourceId: string; targetId: string; filePath: string }
  >();
  for (const { call, normalized, routeKeys } of matched) {
    const sourceId = generateId('File', call.filePath);
    const callable = callables.of(call);
    // ownerLine and callable spans use zero-based syntax rows. Only lineNumber is one-based.
    const owner =
      call.ownerLine === undefined ? undefined : callables.at(call.filePath, call.ownerLine);

    // Connect to every Route node at this URL (one per verb).
    for (const routeKey of routeKeys) {
      const targetId = generateId('Route', routeKey);
      const id = generateId('FETCHES', `${sourceId}->${targetId}`);
      let edge = edges.get(id);
      if (edge === undefined) {
        edge = {
          sourceId,
          targetId,
          filePath: call.filePath,
          via: new Set<string>(),
          bases: new Set<string>(),
          needsSites: false,
          requests: new Map(),
        };
        edges.set(id, edge);
      }
      // A literal or omitted parameter cannot be recovered by comparing the
      // source URL with the route pattern in the HTTP contract extractor.
      if (routeKeyUrl(routeKey) !== normalized) edge.needsSites = true;
      recordFetchSite(edge, call, callable);
      if (owner && !owner.includes('|')) edge.via.add(owner);
    }
  }

  for (const [id, edge] of edges) {
    // Extract consumer accessed keys if file content is available
    let reason = 'fetch-url-match';
    const content = consumerContents?.get(edge.filePath);
    if (content) {
      const accessedKeys = extractConsumerAccessedKeys(content);
      if (accessedKeys.length > 0) {
        reason = `${reason}|keys:${accessedKeys.join(',')}`;
      }
    }

    // Encode multi-fetch count so downstream can set confidence
    const fetchCount = routeCountByFile.get(edge.filePath) ?? 1;
    if (fetchCount > 1) {
      reason = `${reason}|fetches:${fetchCount}`;
    }

    for (const via of [...edge.via].sort(compareCodeUnits)) {
      reason = `${reason}|via:${via}`;
    }
    reason = appendFetchSites(reason, edge);

    graph.addRelationship({
      id,
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      type: 'FETCHES',
      confidence: EdgeConfidence.fetchRoute,
      reason,
    });
  }
};
