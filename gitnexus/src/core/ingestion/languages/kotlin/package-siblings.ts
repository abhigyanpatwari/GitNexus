import { linkKotlinLambdaTypes } from './lambda-types.js';
import { startKotlinClassifierFactories } from './classifier-factories.js';
import { extensionReceiver } from './member-lookup.js';
import { createJvmPackageSiblingVisibility } from '../jvm/package-siblings.js';
import { getKotlinPackageFact } from './package-facts.js';
import { kotlinGradleProjects, kotlinPackageFunctionVisibility } from './capture-side-channel.js';
import { jvmWorkspaceVisibility, type isJvmSourceVisible } from '../jvm/source-visibility.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { BindingRef, ParsedFile, ScopeId } from 'gitnexus-shared';
import { isClassLike } from '../../scope-resolution/scope/walkers.js';

const kotlinPackageSiblingVisibility = createJvmPackageSiblingVisibility({
  languageLabel: 'kotlin',
  getPackageFact: getKotlinPackageFact,
  topLevelFunctionVisibility: kotlinPackageFunctionVisibility,
});

export const populateKotlinPackageSiblings: typeof kotlinPackageSiblingVisibility.populateNamespaceSiblings =
  (parsedFiles, indexes, ctx) => {
    const sourceVisible = jvmWorkspaceVisibility(ctx.fileContents.keys(), kotlinGradleProjects);
    kotlinPackageSiblingVisibility.populateNamespaceSiblings(parsedFiles, indexes, {
      ...ctx,
      sourceVisible,
    });
    const qualified = new Map<string, BindingRef[]>(
      [...(indexes.workspaceFqnBindings ?? [])].map(([name, refs]) => [name, [...refs]]),
    );
    const augmented = indexes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
    populateWildcardFunctions(parsedFiles, indexes, augmented, sourceVisible);
    for (const parsed of parsedFiles) {
      indexQualifiedClasses(parsed, qualified, augmented);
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
    linkKotlinLambdaTypes(parsedFiles, indexes, sourceVisible);
  };

function indexQualifiedClasses(
  parsed: ParsedFile,
  qualified: Map<string, BindingRef[]>,
  augmented: Map<ScopeId, Map<string, BindingRef[]>>,
): void {
  const fact = getKotlinPackageFact(parsed.filePath);
  if (fact?.status !== 'known' || !fact.packageName) return;
  const moduleScope = parsed.scopes.find((scope) => scope.kind === 'Module');
  if (!moduleScope) return;
  for (const refs of moduleScope.bindings.values()) {
    for (const { origin, def } of refs) {
      if (
        origin !== 'local' ||
        def.filePath !== parsed.filePath ||
        !isClassLike(def.type) ||
        def.qualifiedName === undefined
      )
        continue;
      const name = `${fact.packageName}.${def.qualifiedName}`;
      const ref: BindingRef = { def, origin: 'namespace' };
      getOrCreate(qualified, name, () => []).push(ref);
      const own = getOrCreate(augmented, moduleScope.id, () => new Map());
      getOrCreate(own, name, () => []).push(ref);
    }
  }
}

type WildcardGroup = Map<string, BindingRef[]>;
type TargetGroups = { all: WildcardGroup; public: WildcardGroup };
type WildcardBatch = { name: string; refs: BindingRef[] };

type WildcardRequest = {
  scope: ScopeId;
  file: string;
  classifiers: ReadonlySet<string>;
  names: ReadonlySet<string>;
  ranks: ReadonlyMap<WildcardGroup, number>;
};

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  const value = create();
  map.set(key, value);
  return value;
}

function collectVisibleFunctions(bindings: readonly BindingRef[], file: string) {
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
  return { all, exported };
}

/** A target's declarations are stable for one population pass. Preserve the
 * original order of overloads when internal and public declarations interleave. */
class WildcardFunctionCatalog {
  constructor(readonly sourceVisible: typeof isJvmSourceVisible) {}

  private readonly targets = new Map<ScopeId, Map<string, TargetGroups>>();
  index(scope: ScopeId, file: string, indexes: ScopeResolutionIndexes): TargetGroups {
    const files = getOrCreate(this.targets, scope, () => new Map());
    const existing = files.get(file);
    if (existing) return existing;
    const groups: TargetGroups = { all: new Map(), public: new Map() };
    files.set(file, groups);
    for (const [name, bindings] of indexes.bindings.get(scope) ?? []) {
      const { all, exported } = collectVisibleFunctions(bindings, file);
      if (all.length) groups.all.set(name, all);
      if (exported.length) groups.public.set(name, exported.length === all.length ? all : exported);
    }
    return groups;
  }
}

/** A sparse bitmap of catalog group IDs. Only occupied 32-target blocks are stored.
 * Both declaration postings and a file's imports use the same pass-local IDs. */
interface GroupMembership {
  blocks: number[];
  masks: number[];
}

function appendGroup(membership: GroupMembership, id: number): void {
  const block = id >>> 5;
  const mask = 1 << (id & 31);
  const last = membership.blocks.length - 1;
  if (membership.blocks[last] === block) {
    membership.masks[last] |= mask;
  } else {
    membership.blocks.push(block);
    membership.masks.push(mask);
  }
}

/** Find the first occupied block at or after the other set's next block.
 * Consecutive blocks take a single comparison; disjoint ranges are skipped. */
function advanceTo(blocks: readonly number[], from: number, target: number): number {
  let low = from + 1;
  if (low >= blocks.length || blocks[low] >= target) return low;
  let high = blocks.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (blocks[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function visitCommonGroups(
  imports: GroupMembership,
  providers: GroupMembership,
  visit: (id: number) => void,
): void {
  let left = 0;
  let right = 0;
  while (left < imports.blocks.length && right < providers.blocks.length) {
    const a = imports.blocks[left];
    const b = providers.blocks[right];
    if (a < b) left = advanceTo(imports.blocks, left, b);
    else if (b < a) right = advanceTo(providers.blocks, right, a);
    else {
      // An intersecting word enumerates exactly the matching target groups.
      let bits = imports.masks[left++] & providers.masks[right++];
      while (bits) {
        const lowest = bits & -bits;
        visit(a * 32 + 31 - Math.clz32(lowest));
        bits ^= lowest;
      }
    }
  }
}

function rootOf(parents: Int32Array, id: number): number {
  while (parents[id] >= 0) {
    const parent = parents[id];
    if (parents[parent] >= 0) parents[id] = parents[parent];
    id = parent;
  }
  return id;
}

function connectGroups(parents: Int32Array, first: number, second: number): void {
  let a = rootOf(parents, first);
  let b = rootOf(parents, second);
  if (a === b) return;
  // A root stores the negative size of its component.
  if (parents[a] > parents[b]) [a, b] = [b, a];
  parents[a] += parents[b];
  parents[b] = a;
}

/** Group providers that share relatively selective declarations. A widely
 * supplied name (for example, a common helper) can belong to many components
 * without joining all their unrelated declarations. The partition is only an
 * index: every provider of every requested name is still searched. */
function partitionProviders(byName: ReadonlyMap<string, number[]>, groupCount: number) {
  const counts = new Uint32Array(groupCount);
  const totals = new Float64Array(groupCount);
  for (const holders of byName.values()) {
    for (const id of holders) {
      counts[id]++;
      totals[id] += holders.length;
    }
  }
  const parents = new Int32Array(groupCount).fill(-1);
  for (const holders of byName.values()) {
    let first: number | undefined;
    for (const id of holders) {
      if (holders.length * counts[id] > totals[id]) continue;
      if (first === undefined) first = id;
      else connectGroups(parents, first, id);
    }
  }
  return Int32Array.from(parents, (_, id) => rootOf(parents, id));
}

type ComponentGroups = Map<number, GroupMembership>;

function addProvider(membership: ComponentGroups, component: number, id: number): void {
  appendGroup(
    getOrCreate(membership, component, () => ({ blocks: [], masks: [] })),
    id,
  );
}

function wildcardCatalog(requests: readonly WildcardRequest[]) {
  const wanted = new Set<string>();
  const groups = new Set<WildcardGroup>();
  for (const request of requests) {
    for (const name of request.names) wanted.add(name);
    for (const group of request.ranks.keys()) groups.add(group);
  }
  const ordered = [...groups];
  const ids = new Map(ordered.map((group, id) => [group, id]));
  const byName = new Map<string, number[]>();
  for (const [id, group] of ordered.entries()) {
    for (const name of group.keys()) {
      if (wanted.has(name)) getOrCreate(byName, name, () => []).push(id);
    }
  }
  const components = partitionProviders(byName, ordered.length);
  const providers = new Map<string, ComponentGroups>();
  for (const [name, holders] of byName) {
    const membership: ComponentGroups = new Map();
    for (const id of holders) addProvider(membership, components[id], id);
    providers.set(name, membership);
  }
  return { ordered, ids, components, providers };
}

function visitVisibleProviders(
  imports: ComponentGroups,
  providers: ComponentGroups,
  visit: (id: number) => void,
): void {
  const [smaller, larger] =
    imports.size < providers.size ? [imports, providers] : [providers, imports];
  for (const [component, group] of smaller) {
    const other = larger.get(component);
    if (other) visitCommonGroups(group, other, visit);
  }
}

function applyWildcardRequest(
  request: WildcardRequest,
  catalog: ReturnType<typeof wildcardCatalog>,
  classifierFactories: ReturnType<typeof startKotlinClassifierFactories>,
  augmented: Map<ScopeId, Map<string, BindingRef[]>>,
): void {
  const ids = Uint32Array.from(request.ranks.keys(), (group) => catalog.ids.get(group)!);
  const imports: ComponentGroups = new Map();
  ids.sort();
  for (const id of ids) addProvider(imports, catalog.components[id], id);
  const batches: WildcardBatch[][] = [];
  for (const name of request.names) {
    const providers = catalog.providers.get(name);
    if (!providers) continue;
    visitVisibleProviders(imports, providers, (id) => {
      const group = catalog.ordered[id];
      const rank = request.ranks.get(group)!;
      batches[rank] ??= [];
      batches[rank].push({ name, refs: group.get(name)! });
    });
  }
  if (batches.length) {
    const bindings = getOrCreate(augmented, request.scope, () => new Map());
    const fallback = request.classifiers.size
      ? getOrCreate(classifierFactories, request.file, () => new Map())
      : undefined;
    appendWildcardBatches(batches, bindings, request.classifiers, fallback);
  }
}

function populateWildcardFunctions(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  augmented: Map<ScopeId, Map<string, BindingRef[]>>,
  sourceVisible: typeof isJvmSourceVisible,
): void {
  const catalog = new WildcardFunctionCatalog(sourceVisible);
  const requests: WildcardRequest[] = [];
  for (const parsed of parsedFiles) {
    const request = wildcardRequest(parsed, indexes, augmented, catalog);
    if (request) requests.push(request);
  }
  const providers = wildcardCatalog(requests);
  const classifierFactories = startKotlinClassifierFactories(indexes);
  for (const request of requests)
    applyWildcardRequest(request, providers, classifierFactories, augmented);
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
  const own = augmented.get(parsed.moduleScope);
  const moduleBindings = parsed.scopes.find((scope) => scope.id === parsed.moduleScope)?.bindings;
  const classifiers = new Set<string>();
  for (const name of names) {
    const indexed = importerBindings?.get(name) ?? [];
    const local = moduleBindings?.get(name);
    // The finalized file bucket also contains nested members. Only bindings
    // declared in the module can shadow a package star for the entire file.
    // An extension needs a receiver. It cannot hide a star-imported free function.
    const declared = [...(local ?? []), ...indexed.filter((ref) => ref.origin !== 'local')].filter(
      (ref) => !extensionReceiver(ref.def, indexes),
    );
    const visible =
      own
        ?.get(name)
        ?.filter((ref) => ref.origin !== 'wildcard' && !extensionReceiver(ref.def, indexes)) ?? [];
    // Keep the name in the request when both buckets are empty. Ordinary
    // functions also keep the star as a fallback until we know the arguments.
    if (
      declared.every((ref) => ref.def.type === 'Function') &&
      visible.every((ref) => ref.def.type === 'Function')
    )
      continue;
    if (
      declared.every((ref) => isClassLike(ref.def.type)) &&
      visible.every((ref) => isClassLike(ref.def.type))
    )
      classifiers.add(name);
    else names.delete(name);
  }
  if (!names.size) return;
  const targets = visibleWildcardGroups(parsed, packages, indexes, catalog);
  if (!targets.size) return;
  return { scope: parsed.moduleScope, file: parsed.filePath, classifiers, names, ranks: targets };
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
    if (!catalog.sourceVisible(parsed.filePath, file, 'public')) continue;
    const groups = catalog.index(edge.targetModuleScope, file, indexes);
    const group = catalog.sourceVisible(parsed.filePath, file, 'internal')
      ? groups.all
      : groups.public;
    if (group.size && !targets.has(group)) targets.set(group, targets.size);
  }
  return targets;
}

function appendWildcardBatches(
  batches: WildcardBatch[][],
  own: Map<string, BindingRef[]>,
  classifiers: ReadonlySet<string>,
  fallback?: Map<string, BindingRef[]>,
): void {
  const seenIds = new Map<string, Set<BindingRef['def']['nodeId']>>();
  for (const batch of batches) {
    for (const { name, refs: candidates } of batch ?? []) {
      for (const { def } of candidates) {
        const refs = getOrCreate(
          fallback && classifiers.has(name) ? fallback : own,
          name,
          () => [],
        );
        const ids = getOrCreate(seenIds, name, () => new Set(refs.map((ref) => ref.def.nodeId)));
        if (ids.has(def.nodeId)) continue;
        ids.add(def.nodeId);
        refs.push({ def, origin: 'wildcard' });
      }
    }
  }
}

export const isKotlinPackageSiblingVisibilityIncomplete =
  kotlinPackageSiblingVisibility.isVisibilityIncomplete;

export const resolveKotlinSamePackageBase =
  kotlinPackageSiblingVisibility.resolveImplicitInheritanceBase;
