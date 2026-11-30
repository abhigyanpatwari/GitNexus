import { createJvmPackageSiblingVisibility } from '../jvm/package-siblings.js';
import { getKotlinPackageFact } from './package-facts.js';
import { kotlinPackageFunctionVisibility } from './capture-side-channel.js';
import { isJvmSourceVisible } from '../jvm/source-visibility.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { BindingRef, ParsedFile, ScopeId } from 'gitnexus-shared';
import { isClassLike } from '../../scope-resolution/scope/walkers.js';

const kotlinPackageSiblingVisibility = createJvmPackageSiblingVisibility({
  languageLabel: 'kotlin',
  getPackageFact: getKotlinPackageFact,
  topLevelFunctionVisibility: kotlinPackageFunctionVisibility,
});

export const populateKotlinPackageSiblings: typeof kotlinPackageSiblingVisibility.populateNamespaceSiblings =
  (...args) => {
    kotlinPackageSiblingVisibility.populateNamespaceSiblings(...args);
    const [parsedFiles, indexes] = args;
    const qualified = new Map<string, BindingRef[]>(
      [...(indexes.workspaceFqnBindings ?? [])].map(([name, refs]) => [name, [...refs]]),
    );
    const augmented = indexes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
    const wildcardBindings = resolveWildcardFunctions(parsedFiles, indexes, augmented);
    for (const parsed of parsedFiles) {
      const wildcard = wildcardBindings.get(parsed.moduleScope);
      if (wildcard?.size) augmented.set(parsed.moduleScope, wildcard);
      const fact = getKotlinPackageFact(parsed.filePath);
      if (fact?.status !== 'known' || fact.packageName.length === 0) continue;
      const moduleScope = parsed.scopes.find((scope) => scope.kind === 'Module');
      if (moduleScope === undefined) continue;
      for (const refs of moduleScope.bindings.values()) {
        for (const binding of refs) {
          const def = binding.def;
          if (
            binding.origin !== 'local' ||
            def.filePath !== parsed.filePath ||
            !isClassLike(def.type) ||
            def.qualifiedName === undefined
          )
            continue;
          const name = `${fact.packageName}.${def.qualifiedName}`;
          const ref: BindingRef = { def, origin: 'namespace' };
          const candidates = qualified.get(name) ?? [];
          candidates.push(ref);
          qualified.set(name, candidates);
          let own = augmented.get(moduleScope.id);
          if (own === undefined) {
            own = new Map();
            augmented.set(moduleScope.id, own);
          }
          const local = own.get(name) ?? [];
          local.push(ref);
          own.set(name, local);
        }
      }
    }
    // A global qualified spelling must establish one declared type. Keep
    // declaration-local augmentations, which can still prove their own owner.
    for (const [name, refs] of qualified) {
      const owners = new Set(
        refs.filter((ref) => isClassLike(ref.def.type)).map((ref) => ref.def.nodeId),
      );
      if (owners.size > 1) qualified.delete(name);
    }
    Object.assign(indexes, { workspaceFqnBindings: qualified });
  };

type WildcardGroup = Map<string, BindingRef[]>;
type TargetGroups = { all: WildcardGroup; public: WildcardGroup };
type WildcardBatch = { name: string; refs: BindingRef[] };
type GroupRefs = { group: WildcardGroup; refs: BindingRef[] };

type WildcardRequest = {
  scope: ScopeId;
  names: ReadonlySet<string>;
  ranks: ReadonlyMap<WildcardGroup, number>;
  bindings: Map<string, BindingRef[]>;
};
interface ImportShape {
  children?: Map<WildcardGroup, ImportShape>;
  requests?: WildcardRequest[];
}

/** A target's declarations are stable for one population pass. Preserve the
 * original order of overloads when internal and public declarations interleave. */
class WildcardFunctionCatalog {
  private readonly targets = new Map<ScopeId, Map<string, TargetGroups>>();
  index(scope: ScopeId, file: string, indexes: ScopeResolutionIndexes): TargetGroups {
    let files = this.targets.get(scope);
    if (!files) this.targets.set(scope, (files = new Map()));
    const existing = files.get(file);
    if (existing) return existing;
    const groups: TargetGroups = { all: new Map(), public: new Map() };
    files.set(file, groups);
    for (const [name, bindings] of indexes.bindings.get(scope) ?? []) {
      const all: BindingRef[] = [];
      const exported: BindingRef[] = [];
      for (const ref of bindings) {
        if (ref.origin !== 'local' || ref.def.type !== 'Function' || ref.def.filePath !== file)
          continue;
        const visibility = kotlinPackageFunctionVisibility(ref.def);
        if (!visibility) continue;
        all.push(ref);
        if (visibility === 'public') exported.push(ref);
      }
      if (all.length) groups.all.set(name, all);
      if (exported.length) groups.public.set(name, exported.length === all.length ? all : exported);
    }
    return groups;
  }
}

/** Put frequently shared targets first so callers that add their own package
 * reuse the common prefix. Source-order ranks stay separate from membership. */
function groupOrder(requests: readonly WildcardRequest[]) {
  const frequency = new Map<WildcardGroup, number>();
  for (const { ranks } of requests) {
    for (const group of ranks.keys()) frequency.set(group, (frequency.get(group) ?? 0) + 1);
  }
  const buckets: WildcardGroup[][] = [];
  for (const [group, count] of frequency) (buckets[count] ??= []).push(group);
  const ordered = buckets.reverse().flat();
  const ids = new Map(ordered.map((group, id) => [group, id]));
  return { ordered, ids };
}

function indexRequests(requests: readonly WildcardRequest[]): ImportShape {
  const { ordered, ids } = groupOrder(requests);
  const root: ImportShape = {};
  for (const request of requests) {
    let node = root;
    const membership = Uint32Array.from(request.ranks.keys(), (group) => ids.get(group)!);
    for (const id of sortMembershipIds(membership)) {
      const group = ordered[id];
      const children = (node.children ??= new Map());
      let child = children.get(group);
      if (!child) children.set(group, (child = {}));
      node = child;
    }
    (node.requests ??= []).push(request);
  }
  return root;
}

/** Canonicalize identical visible import sets with different declaration orders.
 * IDs are local unsigned integers. At most four byte passes are necessary. */
function sortMembershipIds(ids: Uint32Array): Uint32Array {
  let descending = false;
  let max = 0;
  for (let i = 0; i < ids.length; i++) {
    max = Math.max(max, ids[i]);
    if (i && ids[i - 1] > ids[i]) descending = true;
  }
  if (!descending) return ids;
  let sorted = ids;
  let scratch: Uint32Array = new Uint32Array(ids.length);
  const offsets = new Uint32Array(256);
  for (let shift = 0; shift < 32 && max >>> shift > 0; shift += 8) {
    offsets.fill(0);
    for (const id of sorted) offsets[(id >>> shift) & 255]++;
    let offset = 0;
    for (let digit = 0; digit < offsets.length; digit++) {
      const count = offsets[digit];
      offsets[digit] = offset;
      offset += count;
    }
    for (const id of sorted) scratch[offsets[(id >>> shift) & 255]++] = id;
    const previous = sorted;
    sorted = scratch;
    scratch = previous;
  }
  return sorted;
}

type DemandNode = WildcardGroup | WildcardRequest;

/** Targets that connect otherwise separate caller groups cannot prove that a name
 * requested on one side is wanted in the other side's remaining targets. Find
 * those articulation points in the undirected importer/target graph. */
function connectingTargets(
  requests: readonly WildcardRequest[],
  users: ReadonlyMap<WildcardGroup, WildcardRequest[]>,
): Set<WildcardGroup> {
  const seen = new Map<DemandNode, number>();
  const connectors = new Set<WildcardGroup>();
  const visit = (node: DemandNode) => {
    const order = seen.size;
    seen.set(node, order);
    const neighbors: Iterator<DemandNode> =
      node instanceof Map ? users.get(node)!.values() : node.ranks.keys();
    return { node, order, low: order, neighbors };
  };
  for (const root of requests) {
    if (seen.has(root)) continue;
    // Starting at an importer means a target always has a parent in this DFS.
    const stack = [visit(root)];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const parent = stack[stack.length - 2];
      const next = frame.neighbors.next();
      if (next.done) {
        stack.pop();
        if (parent) {
          parent.low = Math.min(parent.low, frame.low);
          if (parent.node instanceof Map && frame.low >= parent.order) connectors.add(parent.node);
        }
        continue;
      }
      const neighbor = next.value;
      if (neighbor === parent?.node || (neighbor instanceof Map && !users.has(neighbor))) continue;
      const order = seen.get(neighbor);
      if (order === undefined) stack.push(visit(neighbor));
      else frame.low = Math.min(frame.low, order);
    }
  }
  return connectors;
}

/** Only calls in the same connected import component can consume a target's
 * declarations. Discard unrelated names before visiting partially shared paths. */
function pruneUnrequestedNames(requests: readonly WildcardRequest[]): void {
  // An unused declaration cannot connect two otherwise independent import
  // components. Remove globally unrequested names before partitioning.
  const wanted = new Set<string>();
  const targets = new Set<WildcardGroup>();
  for (const request of requests) {
    for (const name of request.names) wanted.add(name);
    for (const group of request.ranks.keys()) targets.add(group);
  }
  for (const group of targets) {
    for (const name of group.keys()) {
      if (!wanted.has(name)) group.delete(name);
    }
  }
  const users = new Map<WildcardGroup, WildcardRequest[]>();
  for (const request of requests) {
    for (const group of request.ranks.keys()) {
      if (!group.size) continue;
      let callers = users.get(group);
      if (!callers) users.set(group, (callers = []));
      callers.push(request);
    }
  }
  // A target with at most two names or two callers costs at most twice its input
  // to visit directly, even if it occurs in a different trie path for each caller.
  // Keep its declarations available without merging unrelated callers' demand.
  for (const [group, callers] of users) {
    if (group.size <= 2 || callers.length <= 2) users.delete(group);
  }
  for (const group of connectingTargets(requests, users)) users.delete(group);
  const visited = new Set<WildcardRequest>();
  for (const start of requests) {
    if (visited.has(start)) continue;
    const groups: WildcardGroup[] = [];
    const names = new Set<string>();
    const pending = [start];
    visited.add(start);
    while (pending.length) {
      const caller = pending.pop()!;
      for (const name of caller.names) names.add(name);
      for (const group of caller.ranks.keys()) {
        const others = users.get(group);
        if (!others) continue;
        users.delete(group);
        groups.push(group);
        for (const other of others) {
          if (visited.has(other)) continue;
          visited.add(other);
          pending.push(other);
        }
      }
    }
    for (const group of groups) {
      for (const name of group.keys()) {
        if (!names.has(name)) group.delete(name);
      }
    }
  }
}

/** Every name in this index is visible along the current import path. Entering
 * and leaving a child changes only that target's contribution. */
function resolveWildcardFunctions(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  augmented: ReadonlyMap<ScopeId, Map<string, BindingRef[]>>,
) {
  const catalog = new WildcardFunctionCatalog();
  const requests: WildcardRequest[] = [];
  for (const parsed of parsedFiles) {
    const request = wildcardRequest(parsed, indexes, augmented, catalog);
    if (request) requests.push(request);
  }
  const result = new Map<ScopeId, Map<string, BindingRef[]>>();
  if (!requests.length) return result;
  pruneUnrequestedNames(requests);
  const visible = new Map<string, GroupRefs[]>();
  type Step =
    | { enter: true; node: ImportShape; group?: WildcardGroup }
    | { enter: false; group: WildcardGroup };
  const stack: Step[] = [{ enter: true, node: indexRequests(requests) }];
  while (stack.length) {
    const step = stack.pop()!;
    if (!step.enter) {
      for (const name of step.group.keys()) {
        const holders = visible.get(name)!;
        holders.pop();
        if (!holders.length) visible.delete(name);
      }
      continue;
    }
    if (step.group) {
      const group = step.group;
      stack.push({ enter: false, group });
      for (const [name, refs] of group) {
        let holders = visible.get(name);
        if (!holders) visible.set(name, (holders = []));
        holders.push({ group, refs });
      }
    }
    for (const request of step.node.requests ?? []) {
      applyWildcardRequest(request, visible);
      if (request.bindings.size) result.set(request.scope, request.bindings);
    }
    for (const [group, node] of step.node.children ?? []) stack.push({ enter: true, node, group });
  }
  return result;
}
/** Package stars are the fallback for an unqualified call. Offer only names
 * used by the caller and declared by a linked package, keeping overloads together. */
function wildcardRequest(
  parsed: ParsedFile,
  indexes: ScopeResolutionIndexes,
  augmented: ReadonlyMap<ScopeId, Map<string, BindingRef[]>>,
  catalog: WildcardFunctionCatalog,
): WildcardRequest | undefined {
  if (!parsed.parsedImports?.length) return;
  const packages = new Set(
    parsed.parsedImports.flatMap((entry) =>
      entry.kind === 'wildcard' && entry.targetRaw?.endsWith('.*')
        ? [entry.targetRaw.slice(0, -2)]
        : [],
    ),
  );
  if (packages.size === 0 || kotlinPackageSiblingVisibility.isVisibilityIncomplete(parsed.filePath))
    return;
  const names = new Set(
    parsed.referenceSites
      .filter((site) => site.kind === 'call' && site.callForm === 'free' && !site.explicitReceiver)
      .map((site) => site.name),
  );
  if (names.size === 0) return;
  const importerBindings = indexes.bindings.get(parsed.moduleScope);
  const own = augmented.get(parsed.moduleScope) ?? new Map<string, BindingRef[]>();
  for (const name of names) {
    if (importerBindings?.has(name) || own.get(name)?.some((ref) => ref.origin !== 'wildcard'))
      names.delete(name);
  }
  if (!names.size) return;
  const targets = visibleWildcardGroups(parsed, packages, indexes, catalog);
  if (!targets.size) return;
  return { scope: parsed.moduleScope, names, ranks: targets, bindings: own };
}

function applyWildcardRequest(
  request: WildcardRequest,
  byName: ReadonlyMap<string, GroupRefs[]>,
): void {
  // Keep edge order, then call-site order within an edge.
  const batches: WildcardBatch[][] = [];
  for (const name of request.names) {
    for (const { group, refs } of byName.get(name) ?? []) {
      const rank = request.ranks.get(group)!;
      (batches[rank] ??= []).push({ name, refs });
    }
  }
  appendWildcardBatches(batches, request.bindings);
}

function visibleWildcardGroups(
  parsed: ParsedFile,
  packages: ReadonlySet<string>,
  indexes: ScopeResolutionIndexes,
  catalog: WildcardFunctionCatalog,
): Map<WildcardGroup, number> {
  const targets = new Map<WildcardGroup, number>();
  for (const edge of indexes.imports.edgesAt(parsed.moduleScope) ?? []) {
    if (edge.kind !== 'wildcard-expanded' || !edge.targetFile || !edge.targetModuleScope) continue;
    const file = edge.targetFile;
    const fact = getKotlinPackageFact(file);
    // A star from an object or class does not import its file's top-level functions.
    if (fact?.status !== 'known' || !packages.has(fact.packageName)) continue;
    if (!isJvmSourceVisible(parsed.filePath, file, 'public')) continue;
    const groups = catalog.index(edge.targetModuleScope, file, indexes);
    const group = isJvmSourceVisible(parsed.filePath, file, 'internal')
      ? groups.all
      : groups.public;
    if (group.size && !targets.has(group)) targets.set(group, targets.size);
  }
  return targets;
}

function appendWildcardBatches(batches: WildcardBatch[][], own: Map<string, BindingRef[]>): void {
  const seenIds = new Map<string, Set<BindingRef['def']['nodeId']>>();
  for (const batch of batches) {
    for (const { name, refs: candidates } of batch ?? []) {
      for (const { def } of candidates) {
        let refs = own.get(name);
        let ids = seenIds.get(name);
        if (!ids) seenIds.set(name, (ids = new Set(refs?.map((ref) => ref.def.nodeId))));
        if (ids.has(def.nodeId)) continue;
        ids.add(def.nodeId);
        if (!refs) own.set(name, (refs = []));
        refs.push({ def, origin: 'wildcard' });
      }
    }
  }
}

export const isKotlinPackageSiblingVisibilityIncomplete =
  kotlinPackageSiblingVisibility.isVisibilityIncomplete;

export const resolveKotlinSamePackageBase =
  kotlinPackageSiblingVisibility.resolveImplicitInheritanceBase;
