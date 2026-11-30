import { buildDominators, reversePostOrder } from '../cfg/reaching-defs-graph.js';
import type { NestInheritanceFacts } from './nest-inherited-routes.js';

type Target = (from: string, source: string) => string | undefined;
type BoundNames = (file: string) => ReadonlySet<string>;
type Edges = ReadonlyMap<string, readonly string[]>;
type Anchors = Map<string, readonly string[]>;
type Requests = ReadonlyMap<string, ReadonlySet<string>>;

interface StarModules {
  readonly files: ReadonlyMap<string, NestInheritanceFacts>;
  readonly targetOf: Target;
  readonly boundNames: BoundNames;
}

/**
 * Index the first explicit providers for requested names. Single-star chains
 * share their nearest binding. At a fork the class resolver compares the ESM
 * bindings of the providers reached on unshadowed paths.
 */
export function indexNestStarChains(
  files: ReadonlyMap<string, NestInheritanceFacts>,
  targetOf: Target,
  boundNames: BoundNames,
): Map<string, readonly string[]> {
  const modules = { files, targetOf, boundNames };
  const requests = collectRequests(modules);
  const { children, boundaries } = singleStarForest(requests.keys(), modules);
  const anchors: Anchors = new Map();
  const bindings = new Map<string, string[]>();
  for (const boundary of boundaries) {
    indexSingleStarTree(boundary, children, requests, boundNames, bindings, anchors);
  }
  indexUnambiguousStarBindings(modules, requests, anchors);
  return anchors;
}

function collectRequests({ files, targetOf }: StarModules) {
  const requests = new Map<string, Set<string>>();
  const collect = (file: string, source: string, name: string) => {
    if (name === 'default') return;
    const target = targetOf(file, source);
    if (target === undefined || !files.get(target)?.starExports.length) return;
    const requested = requests.get(target);
    if (requested) requested.add(name);
    else requests.set(target, new Set([name]));
  };
  for (const [file, facts] of files) {
    for (const { base } of facts.controllers) collect(file, base.source, base.name);
    for (const { base } of facts.classes) {
      if (base && 'source' in base) collect(file, base.source, base.name);
    }
    for (const named of facts.reexports) collect(file, named.source, named.imported);
  }
  return requests;
}

function singleStarForest(entries: Iterable<string>, { files, targetOf }: StarModules) {
  const children = new Map<string, string[]>();
  const visited = new Set<string>();
  const boundaries: string[] = [];
  for (const file of entries) {
    let next = file;
    while (!visited.has(next)) {
      visited.add(next);
      const stars = files.get(next).starExports;
      const parent = stars.length === 1 ? targetOf(next, stars[0]) : undefined;
      if (parent === undefined || !files.has(parent)) {
        boundaries.push(next);
        break;
      }
      append(children, parent, next);
      next = parent;
    }
  }
  return { children, boundaries };
}

/** Visiting parent before child keeps each name's nearest binding at the top of its stack. */
function indexSingleStarTree(
  boundary: string,
  children: Edges,
  requests: Requests,
  boundNames: BoundNames,
  bindings: Map<string, string[]>,
  anchors: Anchors,
) {
  const stack = [{ file: boundary, exit: false }];
  while (stack.length) {
    const { file, exit } = stack.pop();
    const names = boundNames(file);
    if (exit) {
      for (const name of names) bindings.get(name).pop();
      continue;
    }
    for (const name of names) append(bindings, name, file);
    for (const name of requests.get(file) ?? []) {
      anchors.set(file + '\0' + name, [bindings.get(name)?.at(-1) ?? boundary]);
    }
    stack.push({ file, exit: true });
    for (const child of children.get(file) ?? []) stack.push({ file: child, exit: false });
  }
}

interface StarRequest {
  readonly key: string;
  readonly entry: string;
}

interface NamedRequest {
  readonly name: string;
  readonly key: string;
}

interface ProviderBatch {
  readonly providers: string[];
  readonly byEntry: Map<string, NamedRequest[]>;
}

/** Share reverse walks among names with the same providers, or forward walks among names at one entry. */
function indexUnambiguousStarBindings(modules: StarModules, requests: Requests, anchors: Anchors) {
  const demands = forwardSingleRequests(modules, requests, anchors);
  const pending = groupSharedRequests(demands);
  if (!pending.size) return;
  const providers = findProviders(
    modules.files.keys(),
    (name) => pending.has(name),
    modules.boundNames,
  );
  const batches = batchProviderSets(pending, providers, anchors);
  const { forward, reverse } = partitionSearches(batches);
  if (!reverse.length && ![...forward.values()].some((group) => group.length > 1)) return;
  const { outgoing, incoming } = starEdges(modules, reverse.length > 0);
  for (const batch of reverse) indexReverseBatch(batch, incoming, anchors);
  for (const [entry, group] of forward) {
    if (group.length > 1) indexForwardEntry(entry, group, outgoing, modules.boundNames, anchors);
  }
}

/** A barrel with one requested name forwards along its direct edges once. Requests
 * from different barrels can then meet at a module with several requested names. */
function forwardSingleRequests(modules: StarModules, requests: Requests, anchors: Anchors) {
  const { files, boundNames } = modules;
  const demands = new Map<string, Set<string>>();
  const singles: { file: string; name: string }[] = [];
  const request = (file: string, name: string) => {
    if (!files.get(file)?.starExports.length || boundNames(file).has(name)) return;
    const names = demands.get(file);
    if (names) names.add(name);
    else {
      demands.set(file, new Set([name]));
      singles.push({ file, name });
    }
  };
  for (const [file, names] of requests) {
    for (const name of names) request(anchors.get(file + '\0' + name)?.[0] ?? file, name);
  }
  for (const { file, name } of singles) {
    if (demands.get(file).size > 1) continue;
    const next = forwardOneName(file, name, modules, request);
    anchors.set(file + '\0' + name, next);
  }
  return demands;
}

function forwardOneName(
  file: string,
  name: string,
  { files, targetOf }: StarModules,
  request: (file: string, name: string) => void,
) {
  const next = new Set<string>();
  for (const source of files.get(file).starExports) {
    const target = targetOf(file, source);
    if (target !== undefined && target !== file && files.has(target) && !next.has(target)) {
      next.add(target);
      request(target, name);
    }
  }
  return [...next];
}

function groupSharedRequests(demands: Requests) {
  const pending = new Map<string, StarRequest[]>();
  for (const [entry, names] of demands) {
    if (names.size < 2) continue;
    for (const name of names) append(pending, name, { key: entry + '\0' + name, entry });
  }
  return pending;
}

function findProviders(
  files: Iterable<string>,
  isRequested: (name: string) => boolean,
  boundNames: BoundNames,
) {
  const providers = new Map<string, string[]>();
  for (const file of files) {
    for (const name of boundNames(file)) {
      if (isRequested(name)) append(providers, name, file);
    }
  }
  return providers;
}

function batchProviderSets(
  pending: ReadonlyMap<string, StarRequest[]>,
  providers: ReadonlyMap<string, string[]>,
  anchors: Anchors,
) {
  const batches = new Map<string, ProviderBatch>();
  for (const [name, group] of pending) {
    const sources = providers.get(name);
    if (!sources) {
      for (const { key } of group) anchors.set(key, []);
      continue;
    }
    const signature = JSON.stringify(sources);
    let batch = batches.get(signature);
    if (!batch) {
      batch = { providers: sources, byEntry: new Map() };
      batches.set(signature, batch);
    }
    for (const { entry, key } of group) append(batch.byEntry, entry, { name, key });
  }
  return batches;
}

function partitionSearches(batches: ReadonlyMap<string, ProviderBatch>) {
  const forward = new Map<string, NamedRequest[]>();
  const reverse: ProviderBatch[] = [];
  for (const batch of batches.values()) {
    if (batch.providers.length < batch.byEntry.size) {
      reverse.push(batch);
      continue;
    }
    for (const [entry, requests] of batch.byEntry) {
      for (const request of requests) append(forward, entry, request);
    }
  }
  return { forward, reverse };
}

function starEdges({ files, targetOf }: StarModules, needIncoming: boolean) {
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const [file, facts] of files) {
    for (const source of facts.starExports) {
      const target = targetOf(file, source);
      if (target === undefined || !files.has(target)) continue;
      append(outgoing, file, target);
      if (needIncoming) append(incoming, target, file);
    }
  }
  return { outgoing, incoming };
}

function indexReverseBatch(
  { providers, byEntry }: ProviderBatch,
  incoming: Edges,
  anchors: Anchors,
) {
  const stops = new Set(providers);
  const first = new Map<string, string[]>();
  for (const provider of providers) {
    // A path through another declaration of this name cannot forward ours.
    for (const file of reachable(provider, incoming, stops)) {
      if (byEntry.has(file)) append(first, file, provider);
    }
  }
  for (const [entry, group] of byEntry) {
    const sources = first.get(entry) ?? [];
    for (const { key } of group) anchors.set(key, sources);
  }
}

interface ProviderQuery {
  readonly name: string;
  readonly providers: string[];
  readonly keys: string[];
}

function indexForwardEntry(
  entry: string,
  group: NamedRequest[],
  outgoing: Edges,
  boundNames: BoundNames,
  anchors: Anchors,
) {
  const wanted = new Set(group.map(({ name }) => name));
  const reached = reachable(entry, outgoing);
  const byName = findProviders(reached, (name) => wanted.has(name), boundNames);
  const unresolved = groupIndirectProviders(entry, group, byName, outgoing, anchors);
  if (unresolved.size > 1) resolveCompleteLayers(entry, outgoing, unresolved, anchors);
  const shared = unresolved.size > 1;
  const prefixes = shared
    ? boundOnEveryBranch(entry, reached, wanted, outgoing, boundNames)
    : undefined;
  let dominates: ReturnType<typeof dominators> | undefined;
  let paths: ReturnType<typeof indexPaths> | undefined;
  for (const { name, providers, keys } of unresolved.values()) {
    let first: string[];
    const prefix = prefixes?.get(name);
    if (prefix) first = prefix;
    else if (!shared) {
      const stops = new Set(providers);
      first = [...reachable(entry, outgoing, stops)].filter((file) => stops.has(file));
    } else if (providers.length === 2) {
      dominates ??= dominators(entry, reached, outgoing);
      first = unblockedPair(providers, dominates);
    } else {
      paths ??= indexPaths(entry, outgoing);
      first = firstOnPaths(entry, providers, outgoing, paths);
    }
    for (const key of keys) anchors.set(key, first);
  }
}

/** With two providers, one hides the other exactly when it dominates it. */
function unblockedPair(providers: string[], dominates: (first: string, second: string) => boolean) {
  const [left, right] = providers;
  if (dominates(left, right)) return [left];
  if (dominates(right, left)) return [right];
  return providers;
}

function groupIndirectProviders(
  entry: string,
  group: NamedRequest[],
  byName: ReadonlyMap<string, string[]>,
  outgoing: Edges,
  anchors: Anchors,
) {
  // Direct providers have an unblocked edge, and leaf providers cannot hide each other.
  const direct = new Set(outgoing.get(entry));
  const unresolved = new Map<string, ProviderQuery>();
  for (const { name, key } of group) {
    const sources = byName.get(name) ?? [];
    if (
      sources.length < 2 ||
      sources.every((file) => direct.has(file)) ||
      sources.every((file) => !outgoing.has(file))
    ) {
      anchors.set(key, sources);
      continue;
    }
    const signature = JSON.stringify(sources);
    const existing = unresolved.get(signature);
    if (existing) existing.keys.push(key);
    else unresolved.set(signature, { name, providers: sources, keys: [key] });
  }
  return unresolved;
}

/** Map insertion order is breadth-first. Every path to a farther module must
 * cross each smaller shortest-path distance along the way. */
function breadthFirstLayers(entry: string, outgoing: Edges) {
  const distance = new Map([[entry, 0]]);
  const widths = [1];
  for (const [file, depth] of distance) {
    for (const target of outgoing.get(file) ?? []) {
      if (distance.has(target)) continue;
      distance.set(target, depth + 1);
      widths[depth + 1] = (widths[depth + 1] ?? 0) + 1;
    }
  }
  return { distance, widths };
}

function nearestLayer(providers: string[], distance: ReadonlyMap<string, number>) {
  const nearest: string[] = [];
  let depth = Infinity;
  for (const provider of providers) {
    const candidate = distance.get(provider);
    if (candidate < depth) {
      depth = candidate;
      nearest.length = 0;
    }
    if (candidate === depth) nearest.push(provider);
  }
  return { nearest, depth };
}

function resolveCompleteLayers(
  entry: string,
  outgoing: Edges,
  unresolved: Map<string, ProviderQuery>,
  anchors: Anchors,
) {
  const { distance, widths } = breadthFirstLayers(entry, outgoing);
  for (const [signature, { providers, keys }] of unresolved) {
    const { nearest, depth } = nearestLayer(providers, distance);
    // Every provider in the nearest layer has an unblocked shortest path.
    // When the whole layer binds the name, no deeper provider can be first.
    if (nearest.length !== widths[depth]) continue;
    for (const key of keys) anchors.set(key, nearest);
    unresolved.delete(signature);
  }
}

type BranchesOf = (file: string) => ReadonlySet<string>;

function unaryAnchor(
  start: string,
  edges: Edges,
  wanted: ReadonlySet<string>,
  boundNames: BoundNames,
  forwarded: Map<string, string | undefined>,
) {
  let file = start;
  const path: string[] = [];
  while (!forwarded.has(file)) {
    // A cycle containing only single-star forwarders has no origin.
    forwarded.set(file, undefined);
    const targets = edges.get(file);
    if ([...boundNames(file)].some((name) => wanted.has(name)) || (targets?.length ?? 0) > 1) {
      forwarded.set(file, file);
      break;
    }
    if (!targets?.length) break;
    path.push(file);
    file = targets[0];
  }
  const stop = forwarded.get(file);
  for (const step of path) forwarded.set(step, stop);
  return stop;
}

function indexBranchEdges(edges: Edges, wanted: ReadonlySet<string>, boundNames: BoundNames) {
  const forwarded = new Map<string, string | undefined>();
  const anchor = (start: string) => unaryAnchor(start, edges, wanted, boundNames, forwarded);
  const cache = new Map<string, ReadonlySet<string>>();
  const branchesOf: BranchesOf = (file) => {
    const old = cache.get(file);
    if (old) return old;
    const branches = new Set<string>();
    for (const target of edges.get(file) ?? []) {
      const stop = anchor(target);
      if (stop !== undefined && stop !== file) branches.add(stop);
    }
    cache.set(file, branches);
    return branches;
  };
  return { anchor, branchesOf };
}

/** A corridor ends at its first join or fork. A join has two distinct incoming
 * effective edges, even when several original edges forward to the same file. */
function findBranchJoins(
  entry: string,
  reached: ReadonlySet<string>,
  anchor: (file: string) => string | undefined,
  branchesOf: BranchesOf,
) {
  const incoming = new Set<string>();
  const joins = new Set<string>();
  for (const from of reached) {
    if (from !== entry && anchor(from) !== from) continue;
    for (const to of branchesOf(from)) {
      if (incoming.has(to)) joins.add(to);
      else incoming.add(to);
    }
  }
  return joins;
}

interface BranchTraversal {
  readonly wanted: ReadonlySet<string>;
  readonly boundNames: BoundNames;
  readonly branchesOf: BranchesOf;
  readonly joins: ReadonlySet<string>;
  readonly seen: Set<string>;
  readonly first: Map<string, string[]>;
}

/** Each top-level branch must stop at a binding for the name's first providers
 * to be complete. Incomplete names fall through to the general search. */
function boundOnEveryBranch(
  entry: string,
  reached: ReadonlySet<string>,
  wanted: ReadonlySet<string>,
  edges: Edges,
  boundNames: BoundNames,
): Map<string, string[]> {
  const { anchor, branchesOf } = indexBranchEdges(edges, wanted, boundNames);
  const branches = branchesOf(entry);
  const joins = findBranchJoins(entry, reached, anchor, branchesOf);
  const first = new Map<string, string[]>();
  const traversal = { wanted, boundNames, branchesOf, joins, seen: new Set([entry]), first };
  const covered = new Map<string, number>();
  for (const start of branches) {
    const closed = scanBranch(start, traversal);
    for (const name of closed) covered.set(name, (covered.get(name) ?? 0) + 1);
  }
  for (const name of first.keys()) if (covered.get(name) !== branches.size) first.delete(name);
  return first;
}

function scanBranch(start: string, traversal: BranchTraversal) {
  const { boundNames, wanted, seen, first, branchesOf } = traversal;
  const closed = new Set<string>();
  let file: string | undefined = start;
  while (file !== undefined && !seen.has(file)) {
    seen.add(file);
    for (const name of boundNames(file)) {
      if (wanted.has(name) && !closed.has(name)) {
        closed.add(name);
        append(first, name, file);
      }
    }
    const next = branchesOf(file);
    if (next.size < 2) {
      file = next.values().next().value;
      continue;
    }
    file = scanFork(next, closed, traversal);
  }
  return closed;
}

/** Stage bindings on each arm until all arms reach a common continuation. An
 * arm without a binding can still contribute one through the continuation. */
function scanFork(
  next: ReadonlySet<string>,
  closed: Set<string>,
  traversal: BranchTraversal,
): string | undefined {
  const onArms = new Map<string, string[]>();
  let join: string | undefined;
  for (const startArm of next) {
    const arm = walkArm(startArm, closed, onArms, traversal);
    if (traversal.seen.has(arm) || (join !== undefined && join !== arm)) return undefined;
    join = arm;
  }
  if (join === undefined) return undefined;
  for (const [name, sources] of onArms) {
    for (const source of sources) append(traversal.first, name, source);
    if (sources.length === next.size) closed.add(name);
  }
  return join;
}

function walkArm(
  startArm: string,
  closed: ReadonlySet<string>,
  onArms: Map<string, string[]>,
  traversal: BranchTraversal,
) {
  const { joins, seen, branchesOf, boundNames, wanted } = traversal;
  const hidden = new Set<string>();
  let arm = startArm;
  while (!joins.has(arm) && !seen.has(arm)) {
    const onward = branchesOf(arm);
    if (onward.size !== 1) break;
    seen.add(arm);
    for (const name of boundNames(arm)) {
      if (!wanted.has(name) || closed.has(name) || hidden.has(name)) continue;
      hidden.add(name);
      append(onArms, name, arm);
    }
    arm = onward.values().next().value;
  }
  return arm;
}

/** Preorder intervals on the dominator tree answer single-blocker queries. */
function dominators(
  entry: string,
  reached: ReadonlySet<string>,
  edges: ReadonlyMap<string, readonly string[]>,
): (first: string, second: string) => boolean {
  const ids = new Map([...reached].map((file, i) => [file, i]));
  const successors: number[][] = [];
  const predecessors: number[][] = Array.from(ids, () => []);
  for (const [file, id] of ids) {
    const next = (edges.get(file) ?? []).map((target) => ids.get(target));
    successors.push(next);
    for (const target of next) predecessors[target].push(id);
  }
  const root = ids.get(entry);
  const { order } = reversePostOrder(root, successors, ids.size);
  const parent = buildDominators(order, predecessors, root, ids.size);
  const children: number[][] = Array.from(ids, () => []);
  for (const id of order) if (id !== root) children[parent[id]].push(id);
  const begin: number[] = [];
  const end: number[] = [];
  const stack = [root];
  let time = 0;
  while (stack.length) {
    const id = stack.pop();
    if (id < 0) end[-id - 1] = time;
    else {
      begin[id] = time++;
      stack.push(-id - 1);
      for (const child of children[id]) stack.push(child);
    }
  }
  return (first, second) => {
    const a = ids.get(first);
    const b = ids.get(second);
    return begin[a] <= begin[b] && begin[b] < end[a];
  };
}

interface PathSpan {
  readonly file: string;
  readonly start: number;
  end: number;
}

/** A DFS path that reaches a provider before any other binding proves it is
 * visible. Preorder intervals describe all of those paths at once. */
function indexPaths(entry: string, edges: ReadonlyMap<string, readonly string[]>) {
  const incoming = new Map<string, string[]>();
  const spans = new Map<string, PathSpan>();
  const enter = (file: string) => {
    const span = { file, start: spans.size, end: 0 };
    spans.set(file, span);
    return { span, targets: edges.get(file) ?? [], next: 0 };
  };
  const stack = [enter(entry)];
  while (stack.length) {
    const visit = stack.at(-1);
    if (visit.next === visit.targets.length) {
      visit.span.end = spans.size;
      stack.pop();
    } else {
      const target = visit.targets[visit.next++];
      append(incoming, target, visit.span.file);
      if (!spans.has(target)) stack.push(enter(target));
    }
  }
  return { incoming, spans };
}

function splitTreeProviders(providers: readonly string[], paths: ReturnType<typeof indexPaths>) {
  const spans = providers.map((file) => paths.spans.get(file)).sort((a, b) => a.start - b.start);
  const first: PathSpan[] = [];
  const unresolved: string[] = [];
  for (const span of spans) {
    if (span.start >= (first.at(-1)?.end ?? 0)) first.push(span);
    else unresolved.push(span.file);
  }
  return { first, unresolved };
}

function treePathIsOpen(position: number, first: readonly PathSpan[]) {
  let low = 0;
  let high = first.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (first[mid].end <= position) low = mid + 1;
    else high = mid;
  }
  return low === first.length || position < first[low].start;
}

function* stoppedForward(
  entry: string,
  stops: ReadonlySet<string>,
  edges: Edges,
): Generator<void, string[]> {
  const seen = new Set([entry]);
  const result: string[] = [];
  for (const file of seen) {
    if (stops.has(file)) result.push(file);
    else {
      for (const target of edges.get(file) ?? []) {
        seen.add(target);
        yield;
      }
    }
  }
  return result;
}

/** A reverse path to an open tree path witnesses the provider. Advancing the
 * shared forward search once per reverse edge bounds the work by the shorter
 * search. Its completed result answers every provider at once. */
function collectPathWitness(
  provider: string,
  paths: ReturnType<typeof indexPaths>,
  stops: ReadonlySet<string>,
  search: Generator<void, string[]>,
  treeIsOpen: (file: string) => boolean,
  visible: string[],
): string[] | undefined {
  const seen = new Set([provider]);
  for (const file of seen) {
    for (const parent of paths.incoming.get(file) ?? []) {
      const step = search.next();
      if (step.done) return step.value;
      if (stops.has(parent)) continue;
      if (treeIsOpen(parent)) {
        visible.push(provider);
        return;
      }
      seen.add(parent);
    }
  }
}

/** Complete the proof for providers hidden on the DFS tree. */
function firstOnPaths(
  entry: string,
  providers: readonly string[],
  edges: Edges,
  paths: ReturnType<typeof indexPaths>,
): string[] {
  const { first, unresolved } = splitTreeProviders(providers, paths);
  const visible = first.map((span) => span.file);
  if (!unresolved.length) return visible;
  const treeIsOpen = (file: string) => treePathIsOpen(paths.spans.get(file).start, first);
  const stops = new Set(providers);
  const search = stoppedForward(entry, stops, edges);
  for (const provider of unresolved) {
    const complete = collectPathWitness(provider, paths, stops, search, treeIsOpen, visible);
    if (complete) return complete;
  }
  return visible;
}

function reachable(
  source: string,
  edges: ReadonlyMap<string, readonly string[]>,
  stops?: ReadonlySet<string>,
): Set<string> {
  const seen = new Set([source]);
  for (const file of seen) {
    if (file !== source && stops?.has(file)) continue;
    for (const target of edges.get(file) ?? []) seen.add(target);
  }
  return seen;
}

function append<T>(map: Map<string, T[]>, key: string, value: T) {
  const entries = map.get(key);
  if (entries) entries.push(value);
  else map.set(key, [value]);
}
