import { compareCodeUnits } from '../../../../lib/utils.js';
import type { ExtractedPhpRoute } from '../../route-extractors/laravel.js';
import type { ExtractedPhpRouteRequireBinding } from './router-require-bindings.js';
import {
  extendRouteGroupContext,
  inheritedClassController,
  isPhpRouteFile,
  joinPhpRouteGroupNamespaces,
  mergeLaravelRouteName,
  mergeLumenRouteName,
  mergeRoutePrefixes,
  qualifyStringActionController,
  type PhpRouteReceiverKind,
} from './route-group.js';

export interface PhpRouteRequireContext {
  receiverKind: PhpRouteReceiverKind;
  prefix: string | null;
  namespace: string | null;
  middleware: readonly string[];
  namePrefix: string | null;
  controller: string | null;
}

const IDENTITY_CONTEXT: PhpRouteRequireContext = Object.freeze({
  receiverKind: 'lumen',
  prefix: null,
  namespace: null,
  middleware: Object.freeze([]),
  namePrefix: null,
  controller: null,
});

/**
 * Distinct contexts kept per route file. Chains of route files that each
 * require the next under several groups multiply contexts; past this bound
 * further contexts are dropped rather than growing output exponentially.
 */
const MAX_CONTEXTS_PER_FILE = 256;

const contextKey = (ctx: PhpRouteRequireContext): string =>
  JSON.stringify([
    ctx.prefix,
    ctx.namespace,
    ctx.namePrefix,
    ctx.controller,
    ctx.middleware,
    ctx.namePrefix || ctx.namespace ? ctx.receiverKind : null,
  ]);

function composeContext(
  outer: PhpRouteRequireContext,
  binding: ExtractedPhpRouteRequireBinding,
): PhpRouteRequireContext {
  if (!binding.appliesContext) return outer;
  const receiverKind = binding.receiverKind ?? 'lumen';
  const composed = extendRouteGroupContext(
    { ...outer, namespaceResets: false },
    binding,
    receiverKind,
  );
  return {
    receiverKind,
    prefix: composed.prefix,
    namespace: composed.namespace,
    middleware: composed.middleware,
    namePrefix: composed.namePrefix,
    controller: composed.controller,
  };
}

const compareBindingPosition = (
  a: ExtractedPhpRouteRequireBinding,
  b: ExtractedPhpRouteRequireBinding,
): number => a.lineNumber - b.lineNumber || a.column - b.column;

type Edge = { target: string; binding: ExtractedPhpRouteRequireBinding };

/**
 * In reverse DFS finish order every source component precedes its descendants.
 * Start one walk per source, including a cycle with no incoming edge. Deferred
 * includes do not make their targets reachable when the host itself loads.
 */
function entryHosts(outgoing: Map<string, Edge[]>): string[] {
  const visited = new Set<string>();
  const finish: string[] = [];
  const visit = (start: string, recordOrder: boolean) => {
    const stack = [{ file: start, done: false }];
    while (stack.length) {
      const { file, done } = stack.pop();
      if (done) {
        finish.push(file);
        continue;
      }
      if (visited.has(file)) continue;
      visited.add(file);
      if (recordOrder) stack.push({ file, done: true });
      for (const edge of outgoing.get(file) ?? []) {
        if (!edge.binding.deferred && outgoing.has(edge.target)) {
          stack.push({ file: edge.target, done: false });
        }
      }
    }
  };
  for (const host of [...outgoing.keys()].sort(compareCodeUnits)) visit(host, true);
  visited.clear();
  const starts: string[] = [];
  for (const host of finish.reverse()) {
    if (visited.has(host)) continue;
    starts.push(host);
    visit(host, false);
  }
  return starts.sort(compareCodeUnits);
}

/**
 * Map repo-relative route file paths to every group context under which they
 * may load. A bare require contributes the empty context, so a file loaded
 * both bare and inside a group keeps both. When the host is itself a route
 * file that is required somewhere, each of its contexts wraps the binding's
 * own (transitive requires). A `require_once` is dropped only when an earlier
 * unguarded require already loaded that file in the same entry walk (later in
 * that host, or inside a file the host unguardedly required first). Separate
 * entry files do not share include state. The result does not depend on the
 * order bindings arrive in. Files whose only context is the empty one are
 * omitted: their routes are unchanged.
 */
export function resolvePhpRouterRequireBindings(
  files: Iterable<string>,
  bindings: readonly ExtractedPhpRouteRequireBinding[],
): Map<string, PhpRouteRequireContext[]> {
  const fileSet = new Set([...files].map((f) => f.replaceAll('\\', '/')));

  const outgoing = new Map<string, Edge[]>();
  for (const binding of bindings) {
    const host = binding.filePath.replaceAll('\\', '/');
    const target = binding.requiredPath.replaceAll('\\', '/');
    if (!fileSet.has(target) || !isPhpRouteFile(target)) continue;
    const list = outgoing.get(host);
    if (list) list.push({ target, binding });
    else outgoing.set(host, [{ target, binding }]);
  }
  for (const edges of outgoing.values()) {
    edges.sort((a, b) => compareBindingPosition(a.binding, b.binding));
  }

  type Chain = { file: string; parent: Chain | null };
  const onChain = (chain: Chain | null, file: string): boolean => {
    for (let c = chain; c; c = c.parent) if (c.file === file) return true;
    return false;
  };
  const contextsByFile = new Map<string, Map<string, PhpRouteRequireContext>>();
  const expansionLoads = new Map<string, Set<string>>();
  const loadedKey = (files: Set<string>) => [...files].sort(compareCodeUnits).join('\0');
  const record = (file: string, key: string, ctx: PhpRouteRequireContext): boolean => {
    let contexts = contextsByFile.get(file);
    if (!contexts) {
      contexts = new Map();
      contextsByFile.set(file, contexts);
    }
    if (contexts.has(key)) return true;
    if (contexts.size >= MAX_CONTEXTS_PER_FILE) return false;
    contexts.set(key, ctx);
    return true;
  };
  /**
   * Each entry file has its own include set. A `require_once` is skipped only
   * for that walk, after an earlier unguarded load of the same target.
   * Unguarded requires inline the target's bindings before later siblings.
   * A context past the per-file cap is not expanded. A context already kept
   * is expanded again only when the incoming loaded-file set differs, so a
   * later entry walk still records a nested require_once the first walk
   * skipped. The same loaded set reuses the remembered files and does not
   * rewalk.
   */
  const rememberLoads = (key: string, before: Set<string>, after: Set<string>) => {
    const extra = new Set<string>();
    for (const file of after) if (!before.has(file)) extra.add(file);
    expansionLoads.set(key, extra);
  };
  const expandTarget = (
    edge: Edge,
    ctx: PhpRouteRequireContext,
    chain: Chain,
    loaded: Set<string>,
  ): Set<string> => {
    const key = contextKey(ctx);
    if (!record(edge.target, key, ctx)) return loaded;

    // A conditional include contributes routes without proving that its
    // target or dependencies loaded for later siblings.
    const { unguarded } = edge.binding;
    const next = unguarded ? new Set(loaded).add(edge.target) : loaded;
    const loadKey = `${edge.target}\0${key}\0${loadedKey(next)}`;
    const cached = expansionLoads.get(loadKey);
    if (cached) {
      if (!unguarded) return loaded;
      for (const file of cached) next.add(file);
      return next;
    }
    const after = expand(edge.target, ctx, chain, next);
    rememberLoads(loadKey, next, after);
    return unguarded ? after : loaded;
  };
  const expand = (
    file: string,
    incoming: PhpRouteRequireContext,
    chain: Chain | null,
    loaded: Set<string>,
  ): Set<string> => {
    if (onChain(chain, file)) return loaded;
    const here: Chain = { file, parent: chain };
    let current = loaded;
    for (const edge of outgoing.get(file) ?? []) {
      if (onChain(here, edge.target)) continue;
      if (edge.binding.once && current.has(edge.target)) continue;
      // A require inside a function does not run as the file loads, so it does
      // not inherit the context that loaded this file.
      const base = edge.binding.deferred ? IDENTITY_CONTEXT : incoming;
      current = expandTarget(edge, composeContext(base, edge.binding), here, current);
    }
    return current;
  };
  for (const host of entryHosts(outgoing)) {
    expand(host, IDENTITY_CONTEXT, null, new Set());
  }

  const identityKey = contextKey(IDENTITY_CONTEXT);
  const resolved = new Map<string, PhpRouteRequireContext[]>();
  for (const [file, contexts] of contextsByFile) {
    if (contexts.size === 1 && contexts.has(identityKey)) continue;
    resolved.set(file, [...contexts.values()]);
  }
  return resolved;
}

function applyContext(route: ExtractedPhpRoute, ctx: PhpRouteRequireContext): ExtractedPhpRoute {
  if (ctx === IDENTITY_CONTEXT) return route;
  const prefix = mergeRoutePrefixes(ctx.prefix, route.prefix);
  const middleware = [...ctx.middleware, ...route.middleware];
  const mergedName =
    ctx.receiverKind === 'laravel'
      ? mergeLaravelRouteName(ctx.namePrefix, route.routeName)
      : mergeLumenRouteName(ctx.namePrefix, route.routeName);

  let controllerName = route.controllerName ?? null;
  let controllerQualifiedName = route.controllerQualifiedName ?? null;
  let methodName = route.methodName;
  if (!controllerName && ctx.controller && route.bareMethod) {
    methodName = route.bareMethod;
    const inherited = inheritedClassController(ctx.controller);
    controllerName = inherited.name;
    controllerQualifiedName = inherited.qualified;
  }
  if (route.stringAction && route.controllerName) {
    const composedNs = route.stringActionGroupNamespaceResets
      ? (route.stringActionGroupNamespace ?? null)
      : joinPhpRouteGroupNamespaces(
          ctx.namespace,
          route.stringActionGroupNamespace ?? null,
          ctx.receiverKind,
        );
    controllerQualifiedName = qualifyStringActionController(
      route.controllerName,
      composedNs,
      route.stringActionAbsoluteController ?? false,
      route.controllerQualifiedName,
    );
  }

  return {
    ...route,
    prefix,
    middleware,
    routeName: mergedName,
    controllerName,
    controllerQualifiedName,
    methodName,
  };
}

/** Emit each route once per distinct bootstrap group that loads its file. */
export function applyPhpRouterRequireContexts(
  routes: readonly ExtractedPhpRoute[],
  files: Iterable<string>,
  bindings: readonly ExtractedPhpRouteRequireBinding[],
): ExtractedPhpRoute[] {
  const contextsByFile = resolvePhpRouterRequireBindings(files, bindings);
  if (contextsByFile.size === 0) return [...routes];

  const expanded: ExtractedPhpRoute[] = [];
  for (const route of routes) {
    const normalizedPath = route.filePath.replaceAll('\\', '/');
    const contexts = contextsByFile.get(normalizedPath);
    if (!contexts?.length) {
      expanded.push(route);
      continue;
    }
    for (const ctx of contexts) {
      expanded.push(applyContext(route, ctx));
    }
  }
  return expanded;
}
