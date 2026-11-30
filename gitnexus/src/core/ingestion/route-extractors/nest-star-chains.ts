import { buildDominators, reversePostOrder } from '../cfg/reaching-defs-graph.js';
import type { NestInheritanceFacts } from './nest-inherited-routes.js';

type Target = (from: string, source: string) => string | undefined;

/**
 * Resolve the names actually requested from single-star barrels in one walk.
 * For `export * from './parent'`, the nearest explicit binding on the path to
 * the parent wins. Walking from parent to children lets all the consumers
 * share that path, including when every barrel exports unrelated names too.
 * At a fork, keep the first explicit providers reached by unshadowed star
 * paths. The class resolver compares their actual ESM bindings.
 */
export function indexNestStarChains(
  files: ReadonlyMap<string, NestInheritanceFacts>,
  targetOf: Target,
  boundNames: (file: string) => ReadonlySet<string>,
): Map<string, readonly string[]> {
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

  const children = new Map<string, string[]>();
  const visited = new Set<string>();
  const boundaries: string[] = [];
  for (const file of requests.keys()) {
    let next = file;
    while (!visited.has(next)) {
      visited.add(next);
      const stars = files.get(next).starExports;
      const parent = stars.length === 1 ? targetOf(next, stars[0]) : undefined;
      if (parent === undefined || !files.has(parent)) {
        boundaries.push(next);
        break;
      }
      const group = children.get(parent);
      if (group) group.push(next);
      else children.set(parent, [next]);
      next = parent;
    }
  }

  const anchors = new Map<string, readonly string[]>();
  const bindings = new Map<string, string[]>();
  for (const boundary of boundaries) {
    const stack = [{ file: boundary, exit: false }];
    while (stack.length) {
      const { file, exit } = stack.pop();
      const names = boundNames(file);
      if (exit) {
        for (const name of names) bindings.get(name).pop();
        continue;
      }
      for (const name of names) {
        const path = bindings.get(name);
        if (path) path.push(file);
        else bindings.set(name, [file]);
      }
      for (const name of requests.get(file) ?? []) {
        anchors.set(file + '\0' + name, [bindings.get(name)?.at(-1) ?? boundary]);
      }
      stack.push({ file, exit: true });
      for (const child of children.get(file) ?? []) stack.push({ file: child, exit: false });
    }
  }
  indexUnambiguousStarBindings(files, requests, anchors, targetOf, boundNames);
  return anchors;
}

interface StarRequest {
  readonly key: string;
  readonly entry: string;
}

/** Index first explicit providers for the requested (module, name) pairs.
 * Sharing a provider set permits a reverse search. Queries sharing an entry
 * can instead share forward reachability, paths and dominance information.
 */
function indexUnambiguousStarBindings(
  files: ReadonlyMap<string, NestInheritanceFacts>,
  requests: ReadonlyMap<string, ReadonlySet<string>>,
  anchors: Map<string, readonly string[]>,
  targetOf: Target,
  boundNames: (file: string) => ReadonlySet<string>,
): void {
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
  // A barrel asked for only one name can forward that request along its
  // direct edges once. Distinct entry barrels can then meet at a common
  // module where their different names are resolved in one batch.
  for (const { file, name } of singles) {
    if (demands.get(file).size > 1) continue;
    const next = new Set<string>();
    for (const source of files.get(file).starExports) {
      const target = targetOf(file, source);
      if (target !== undefined && target !== file && files.has(target) && !next.has(target)) {
        next.add(target);
        request(target, name);
      }
    }
    anchors.set(file + '\0' + name, [...next]);
  }
  const pending = new Map<string, StarRequest[]>();
  for (const [entry, names] of demands) {
    if (names.size > 1) {
      for (const name of names) append(pending, name, { key: entry + '\0' + name, entry });
    }
  }
  if (!pending.size) return;
  const providers = new Map<string, string[]>();
  for (const file of files.keys()) {
    for (const name of boundNames(file)) {
      if (pending.has(name)) append(providers, name, file);
    }
  }
  // The same sets of provider modules often export several different names.
  // A reverse walk for one set answers all of its entries at once.
  type ProviderBatch = {
    providers: string[];
    byEntry: Map<string, { name: string; key: string }[]>;
  };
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
  const forward = new Map<string, { name: string; key: string }[]>();
  const reverse: ProviderBatch[] = [];
  for (const batch of batches.values()) {
    if (batch.providers.length < batch.byEntry.size) reverse.push(batch);
    else {
      for (const [entry, requests] of batch.byEntry) {
        for (const request of requests) append(forward, entry, request);
      }
    }
  }
  if (!reverse.length && ![...forward.values()].some((group) => group.length > 1)) return;
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const [file, facts] of files) {
    for (const source of facts.starExports) {
      const target = targetOf(file, source);
      if (target !== undefined && files.has(target)) {
        append(outgoing, file, target);
        if (reverse.length) append(incoming, target, file);
      }
    }
  }
  for (const { providers, byEntry } of reverse) {
    const stops = new Set(providers);
    const first = new Map<string, string[]>();
    for (const provider of providers) {
      // Walk the star graph backwards as far as the other declarations of
      // this name. A path past one of those declarations cannot forward ours.
      for (const file of reachable(provider, incoming, stops)) {
        if (byEntry.has(file)) append(first, file, provider);
      }
    }
    for (const [entry, group] of byEntry) {
      const sources = first.get(entry) ?? [];
      for (const { key } of group) anchors.set(key, sources);
    }
  }
  for (const [entry, group] of forward) {
    if (group.length < 2) continue;
    const wanted = new Set(group.map(({ name }) => name));
    const reached = reachable(entry, outgoing);
    const byName = new Map<string, string[]>();
    for (const file of reached) {
      for (const name of boundNames(file)) if (wanted.has(name)) append(byName, name, file);
    }

    // Any direct star edge is already a path with no intervening binding.
    // Leaf providers also cannot hide one another. These checks avoid a full
    // walk per name when one high-fanout barrel exposes many alias pairs.
    const direct = new Set(outgoing.get(entry));
    const unresolved = new Map<string, { name: string; providers: string[]; keys: string[] }>();
    for (const { name, key } of group) {
      const sources = byName.get(name) ?? [];
      if (
        sources.length < 2 ||
        sources.every((file) => direct.has(file)) ||
        sources.every((file) => !outgoing.has(file))
      ) {
        anchors.set(key, sources);
      } else {
        const signature = JSON.stringify(sources);
        const existing = unresolved.get(signature);
        if (existing) existing.keys.push(key);
        else unresolved.set(signature, { name, providers: sources, keys: [key] });
      }
    }
    if (unresolved.size > 1) {
      const distance = new Map([[entry, 0]]);
      const widths = [1];
      // Map insertion order is breadth-first. Every path to a farther
      // module crosses each smaller shortest-path distance along the way.
      for (const [file, depth] of distance) {
        for (const target of outgoing.get(file) ?? []) {
          if (distance.has(target)) continue;
          distance.set(target, depth + 1);
          widths[depth + 1] = (widths[depth + 1] ?? 0) + 1;
        }
      }
      for (const [signature, { providers, keys }] of unresolved) {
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
        // Each nearest provider has an unblocked shortest path. If that
        // whole layer binds the name, no deeper provider can be first.
        if (nearest.length !== widths[depth]) continue;
        for (const key of keys) anchors.set(key, nearest);
        unresolved.delete(signature);
      }
    }
    const prefixes =
      unresolved.size > 1
        ? boundOnEveryBranch(entry, reached, wanted, outgoing, boundNames)
        : undefined;
    let dominates: ((first: string, second: string) => boolean) | undefined;
    let paths: ReturnType<typeof indexPaths> | undefined;
    for (const { name, providers, keys } of unresolved.values()) {
      let first: string[];
      const prefix = prefixes?.get(name);
      if (prefix) first = prefix;
      else if (providers.length === 2 && unresolved.size > 1) {
        // With one competing provider, it hides this binding exactly when
        // every path to the binding passes through the competitor.
        dominates ??= dominators(entry, reached, outgoing);
        const [left, right] = providers;
        first = dominates(left, right) ? [left] : dominates(right, left) ? [right] : providers;
      } else if (unresolved.size > 1) {
        paths ??= indexPaths(entry, outgoing);
        first = firstOnPaths(entry, providers, outgoing, paths);
      } else {
        const stops = new Set(providers);
        first = [...reachable(entry, outgoing, stops)].filter((file) => stops.has(file));
      }
      for (const key of keys) anchors.set(key, first);
    }
  }
}

/** Scan each branch through unary paths and reconverging forks. A name is
 * complete only when each top-level branch has stopped at explicit bindings.
 * Incomplete coverage falls through to the general search. */
function boundOnEveryBranch(
  entry: string,
  reached: ReadonlySet<string>,
  wanted: ReadonlySet<string>,
  edges: ReadonlyMap<string, readonly string[]>,
  boundNames: (file: string) => ReadonlySet<string>,
): Map<string, string[]> {
  const forwarded = new Map<string, string | undefined>();
  const anchor = (start: string) => {
    let file = start;
    const path = [];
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
  };
  const cache = new Map<string, ReadonlySet<string>>();
  const branchesOf = (file: string): ReadonlySet<string> => {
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
  const branches = branchesOf(entry);
  // A corridor ends at its first join or fork. Count incoming effective
  // edges only once, including when different file paths forward to the
  // same module. A direct arm to the continuation has an empty corridor.
  const incoming = new Set<string>();
  const joins = new Set<string>();
  for (const from of reached) {
    if (from !== entry && anchor(from) !== from) continue;
    for (const to of branchesOf(from)) {
      if (incoming.has(to)) joins.add(to);
      else incoming.add(to);
    }
  }
  const seen = new Set([entry]);
  const first = new Map<string, string[]>();
  const covered = new Map<string, number>();
  for (const start of branches) {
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
      // Stage the first bindings on each arm. An open arm can still
      // contribute another binding through the common continuation.
      const onArms = new Map<string, string[]>();
      let join: string | undefined;
      let complete = true;
      for (const startArm of next) {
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
        if (seen.has(arm) || (join !== undefined && join !== arm)) {
          complete = false;
          break;
        }
        join = arm;
      }
      if (!complete || join === undefined) break;
      for (const [name, sources] of onArms) {
        for (const source of sources) append(first, name, source);
        if (sources.length === next.size) closed.add(name);
      }
      file = join;
    }
    for (const name of closed) covered.set(name, (covered.get(name) ?? 0) + 1);
  }
  for (const name of first.keys()) if (covered.get(name) !== branches.size) first.delete(name);
  return first;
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

/** A DFS path that reaches a provider before any other binding proves it is
 * visible. Preorder intervals describe all of those paths at once. */
function indexPaths(entry: string, edges: ReadonlyMap<string, readonly string[]>) {
  const incoming = new Map<string, string[]>();
  const spans = new Map<string, { file: string; start: number; end: number }>();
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

/** Complete the proof for nodes hidden on the DFS tree. A reverse path to
 * any node with an unblocked tree path is a witness. Advance the ordinary
 * stopped forward search one edge per reverse edge, so it can finish first
 * when its explored prefix is smaller than the reverse search. */
function firstOnPaths(
  entry: string,
  providers: readonly string[],
  edges: ReadonlyMap<string, readonly string[]>,
  paths: ReturnType<typeof indexPaths>,
): string[] {
  const spans = providers.map((file) => paths.spans.get(file)).sort((a, b) => a.start - b.start);
  const first: typeof spans = [];
  const unresolved: string[] = [];
  for (const span of spans) {
    if (span.start >= (first.at(-1)?.end ?? 0)) first.push(span);
    else unresolved.push(span.file);
  }
  if (!unresolved.length) return first.map((span) => span.file);
  const treeIsOpen = (file: string) => {
    const position = paths.spans.get(file).start;
    let low = 0;
    let high = first.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (first[mid].end <= position) low = mid + 1;
      else high = mid;
    }
    return low === first.length || position < first[low].start;
  };
  const stops = new Set(providers);
  function* forward(): Generator<void, string[]> {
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
  const search = forward();
  const visible = first.map((span) => span.file);
  for (const provider of unresolved) {
    const seen = new Set([provider]);
    witness: for (const file of seen) {
      for (const parent of paths.incoming.get(file) ?? []) {
        const step = search.next();
        if (step.done) return step.value;
        if (stops.has(parent)) continue;
        if (treeIsOpen(parent)) {
          visible.push(provider);
          break witness;
        }
        seen.add(parent);
      }
    }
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
