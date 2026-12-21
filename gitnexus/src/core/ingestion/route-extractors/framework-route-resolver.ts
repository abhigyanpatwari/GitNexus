import type {
  FrameworkAllocation,
  FrameworkCallFact,
  FrameworkExpression,
  FrameworkImportResolver,
  FrameworkModuleClassifier,
  FrameworkMount,
  FrameworkPaths,
  FrameworkRouteFacts,
  ResolvedFrameworkRoutes,
} from './framework-route-types.js';
import type { ExtractedFetchCall } from '../workers/parse-worker.js';
import { registrationSiteKey } from './request-site.js';
import { tarjanScc } from '../cfg/reaching-defs-graph.js';

const VERBS = new Set(['get', 'head', 'options', 'post', 'put', 'delete', 'patch', 'all']);
const EXPRESS_FACTORY_NAMES = new Set(['default', '*', 'require']);
const NAMESPACE_NAMES = new Set(['*', 'require']);

/** GET handlers that can serve HEAD when no explicit HEAD mapping takes priority. */
export function servesHeadViaGet(source: string): boolean {
  return (
    source === 'decorator-express.get' ||
    source === 'decorator-router.get' ||
    source === 'decorator-GetMapping' ||
    source === 'decorator-RequestMapping'
  );
}

/** Both captures use the same source coordinates, even across embedded script blocks. */
export function withoutRouteRegistrations(
  calls: readonly ExtractedFetchCall[],
  registrations: ReadonlySet<string>,
): ExtractedFetchCall[] {
  return calls.filter(
    (call) =>
      !call.requestSite || !registrations.has(registrationSiteKey(call.filePath, call.requestSite)),
  );
}

function externalFrameworkImport(
  source: string,
  name: string,
  optional: boolean,
): Value | undefined {
  if (source === 'express') {
    const optionalParameters = optional || undefined;
    if (name === 'Router') return { kind: 'factory', framework: 'router', optionalParameters };
    if (EXPRESS_FACTORY_NAMES.has(name))
      return { kind: 'factory', framework: 'express', optionalParameters };
  }
  if (source === 'hono') {
    if (name === 'Hono') return { kind: 'factory', framework: 'hono' };
    if (NAMESPACE_NAMES.has(name)) return { kind: 'module', filePath: 'package:hono' };
  }
  return undefined;
}

/**
 * The paths a registration publishes, or `null` or `undefined` when it is withheld. Hono accepts
 * every path it can read. For Express, a path that only Express 4 accepts is published when the
 * manifest shows Express 4, and withheld otherwise.
 */
function pathsFor(
  paths: FrameworkPaths | null,
  allocation: FrameworkAllocation,
): string[] | null | undefined {
  if (!paths) return undefined;
  if (Array.isArray(paths)) return paths;
  if (
    allocation.kind === 'hono' ||
    (allocation.optionalParameters &&
      (paths.express === 'optional-parameter' || paths.express === 'rejected-literal'))
  )
    return paths.hono;
  return paths.express === 'unknown' ? undefined : null;
}

const MAX_RESOLUTION_DEPTH = 128;
const MAX_RESOLUTION_STEPS = 10_000;
type Value =
  | { kind: 'factory'; framework: 'express' | 'router' | 'hono'; optionalParameters?: true }
  | { kind: 'module'; filePath: string }
  | { kind: 'instance'; allocation: FrameworkAllocation }
  | { kind: 'builder'; receiverId: string; id: string; paths: string[] }
  | { kind: 'array'; elements: (Value | undefined)[] }
  | { kind: 'handler'; fn?: string }
  /**
   * A module-scope constant's route path, with every file it was read through. A registration in
   * another file takes it only once each of those files has settled before the registration runs.
   */
  | { kind: 'path'; paths: FrameworkPaths; files: string[]; origin?: string };

/** A value read through `filePath` as well: the path must be settled there too. */
const through = (value: Value | undefined, filePath: string): Value | undefined =>
  value?.kind === 'path' && !value.files.includes(filePath)
    ? { ...value, files: [...value.files, filePath] }
    : value;

/** Route paths are visible only to the registration that asks for one. */
const withoutPaths = (value: Value | undefined): Value | undefined =>
  value?.kind === 'path'
    ? undefined
    : value?.kind === 'array'
      ? { kind: 'array', elements: value.elements.map(withoutPaths) }
      : value;

/** The paths a call registers or mounts, or `null` or `undefined` when the registration is withheld. */
function instanceCallPaths(
  receiver: Value | undefined,
  paths: FrameworkPaths | null,
): string[] | null | undefined {
  return receiver?.kind === 'instance' ? pathsFor(paths, receiver.allocation) : undefined;
}

/**
 * `use` and the verb methods return the application, so a call chained after one whose own path is
 * withheld still registers: only that registration's path stays withheld. A call after a
 * registration that throws never ran. Express 5 throws on a path that is version-sensitive
 * (`/ab+cd`, `/:id?`), written as a constant or as a literal, so the chain goes on only when the
 * manifest shows Express 4, whichever way the path is written. A plain, absent or unknown path
 * (`/v{1}`, `/:índice`) does not throw and does not end the chain. Hono accepts every path it can read.
 * A path read before its declaration has run (`throws`) ends the chain for every framework.
 */
function chainContinues(paths: FrameworkPaths | null, allocation: FrameworkAllocation): boolean {
  if (!paths || Array.isArray(paths)) return true;
  if (paths.express === 'throws') return false;
  return (
    allocation.kind === 'hono' ||
    paths.express === 'unknown' ||
    allocation.optionalParameters === true
  );
}

type ExportResult = { found: boolean; value?: Value };
const keyOf = (value: Value): string => {
  switch (value.kind) {
    case 'factory':
      return `factory:${value.framework}:${!!value.optionalParameters}`;
    case 'module':
      return `module:${value.filePath}`;
    case 'instance':
      return `instance:${value.allocation.id}`;
    case 'builder':
      return `builder:${value.id}`;
    case 'array':
      return `array:${value.elements.map((element) => element && keyOf(element)).join(',')}`;
    case 'handler':
      return `handler:${value.fn ?? ''}`;
    case 'path':
      // The declaring binding identifies the constant: an ES star export agrees on a name that
      // every source resolves to the same binding, whichever barrels it was re-exported through.
      return `path:${value.origin ?? ''}:${JSON.stringify(value.paths)}`;
  }
};

/** Resolve explicit static provenance without parsing, filesystem guesses, or execution. */
export function resolveFrameworkRouteFacts(
  files: readonly FrameworkRouteFacts[],
  resolveImportTargets: FrameworkImportResolver,
  acceptsOptionalParameters?: (importer: string) => boolean,
  registrationSites?: Set<string>,
  modules?: FrameworkModuleClassifier,
): ResolvedFrameworkRoutes {
  const byFile = new Map(files.map((file) => [file.filePath, file]));
  /** Module-scope `const` bindings: a path flows through no other declaration. */
  const constantIds = new Set(files.flatMap((file) => file.constants ?? []));
  const builders = new Map<
    string,
    { filePath: string; position: NonNullable<FrameworkCallFact['position']> }
  >();
  for (const file of files) {
    for (const { method, position } of file.calls) {
      if (method === 'route' && position)
        builders.set(`${file.filePath}:${position.offset}`, { filePath: file.filePath, position });
    }
  }
  const bindings = new Map<string, { filePath: string; values: FrameworkExpression[] }>();
  const invalidBindings = new Set(files.flatMap((file) => file.invalidBindings));
  for (const file of files)
    for (const binding of file.bindings) {
      const entry = bindings.get(binding.id) ?? { filePath: file.filePath, values: [] };
      entry.values.push(binding.value);
      bindings.set(binding.id, entry);
    }
  const allocations = new Map<string, FrameworkAllocation>();
  const cache = new Map<string, Value>();
  let remainingSteps = MAX_RESOLUTION_STEPS;
  const invalidValues = new Set<string>();
  const moduleTargets = new Map<string, readonly string[]>();
  const targetsOf = (filePath: string, source: string): readonly string[] => {
    const key = `${filePath}\0${source}`;
    if (!moduleTargets.has(key)) {
      moduleTargets.set(key, [...new Set(resolveImportTargets(filePath, source))]);
    }
    return moduleTargets.get(key)!;
  };
  const targetFor = (filePath: string, source: string): string | undefined => {
    const targets = targetsOf(filePath, source);
    return targets.length === 1 && byFile.has(targets[0]) ? targets[0] : undefined;
  };
  /** Set while a registration evaluates its own path argument; see `withoutPaths`. */
  let allowPaths = false;
  /** Set once mutations are known: no imported path is read before then. */
  let pathsReady = false;
  /**
   * The imported path a chained registration reads, when settled: a registration after it runs
   * only if this one did not throw (`chainContinues`).
   */
  const chainPaths = (
    call: Extract<FrameworkExpression, { kind: 'call' }>,
    filePath: string,
    visiting: Set<string>,
    depth: number,
  ): FrameworkPaths | null => {
    const argument = call.pathArgument;
    return pathsReady && argument
      ? settledPath(argument, filePath, !!call.deferred, () =>
          evaluate(argument, filePath, visiting, depth + 1),
        )
      : null;
  };
  // Which names a file can publish, directly or through `export *`. `opaque`: some star
  // source is unresolved, or the chain is deeper than the resolver explores, so it may
  // publish anything and lookups walk it under the usual bounds. `null`: the file
  // reaches an `export *` cycle, so lookups there keep walking every star source.
  type Published = { readonly names: ReadonlySet<string>; readonly opaque: boolean } | null;
  const published = new Map<string, Published>();
  const tooDeep: Published = { names: new Set(), opaque: true };
  const publishedBy = (filePath: string, active = new Set<string>()): Published => {
    if (published.has(filePath)) return published.get(filePath)!;
    const file = byFile.get(filePath);
    if (!file || active.has(filePath)) return null;
    // Not cached: the same file reached from a shallower barrel is still indexable.
    if (active.size >= MAX_RESOLUTION_DEPTH) return tooDeep;
    active.add(filePath);
    const names = new Set(file.exports.map((entry) => entry.name));
    let opaque = false;
    let cyclic = false;
    for (const source of file.starExports) {
      const target = targetFor(filePath, source);
      const inner = target === undefined ? undefined : publishedBy(target, active);
      if (inner === null) {
        cyclic = true;
        break;
      }
      if (inner === undefined || inner.opaque) opaque = true;
      else for (const name of inner.names) if (name !== 'default') names.add(name);
    }
    active.delete(filePath);
    const result = cyclic ? null : { names, opaque };
    published.set(filePath, result);
    return result;
  };
  // Per file: name -> positions of the star sources that can publish it, plus the
  // positions of sources that may publish anything. A lookup through a wide `export *`
  // barrel visits only those, not every star source per lookup (O(N^2) over N consumers
  // of one barrel). Positions keep the original source order for the candidates.
  type StarIndex = { readonly byName: Map<string, number[]>; readonly always: number[] } | null;
  const starIndexes = new Map<string, StarIndex>();
  const buildStarIndex = (filePath: string, file: FrameworkRouteFacts): StarIndex => {
    const index = { byName: new Map<string, number[]>(), always: [] as number[] };
    for (const [position, source] of file.starExports.entries()) {
      const target = targetFor(filePath, source);
      const inner = target === undefined ? undefined : publishedBy(target);
      if (inner === null) return null;
      if (inner === undefined || inner.opaque) {
        index.always.push(position);
        continue;
      }
      for (const name of inner.names) {
        if (name === 'default') continue;
        const positions = index.byName.get(name);
        if (positions) positions.push(position);
        else index.byName.set(name, [position]);
      }
    }
    return index;
  };
  const starSources = (
    filePath: string,
    file: FrameworkRouteFacts,
    name: string,
  ): readonly string[] => {
    if (!starIndexes.has(filePath)) starIndexes.set(filePath, buildStarIndex(filePath, file));
    const index = starIndexes.get(filePath)!;
    if (index === null) return file.starExports;
    const { always } = index;
    const named = index.byName.get(name) ?? [];
    // Merge the two ascending position lists back into source order.
    const sources: string[] = [];
    for (let a = 0, n = 0; a < always.length || n < named.length; ) {
      const next = n >= named.length || (a < always.length && always[a] < named[n]);
      sources.push(file.starExports[next ? always[a++] : named[n++]]);
    }
    return sources;
  };
  const exportValue = (
    filePath: string,
    name: string,
    visiting: Set<string>,
    depth: number,
  ): ExportResult => {
    const key = `export:${filePath}\0${name}`;
    // Unknown due to a bound must compete with other star candidates; treating
    // it as absent could publish a winner from an incompletely explored barrel.
    if (--remainingSteps <= 0 || depth > MAX_RESOLUTION_DEPTH) return { found: true };
    if (visiting.has(key)) return { found: false };
    const file = byFile.get(filePath);
    if (!file) return { found: false };
    const direct = file.exports.filter((entry) => entry.name === name);
    const next = new Set(visiting).add(key);
    if (direct.length)
      return {
        found: true,
        ...(direct.length === 1
          ? { value: evaluate(direct[0].value, filePath, next, depth + 1) }
          : {}),
      };
    // A star export never republishes default. Explicit exports above win.
    if (name === 'default') return { found: false };
    const candidates: ExportResult[] = [];
    for (const source of starSources(filePath, file, name)) {
      const target = targetFor(filePath, source);
      if (!target) {
        candidates.push({ found: true });
        continue;
      }
      const candidate = exportValue(target, name, next, depth + 1);
      if (candidate.found) candidates.push(candidate);
    }
    if (remainingSteps <= 0) return { found: true };
    if (!candidates.length) return { found: false };
    const first = candidates[0].value;
    const agreed =
      first &&
      candidates.every((candidate) => candidate.value && keyOf(candidate.value) === keyOf(first))
        ? first
        : undefined;
    return {
      found: true,
      // A path published through `export *` is read through this barrel, and through every
      // source that agreed on it, so each of them must have settled as well.
      value: through(
        agreed?.kind === 'path'
          ? {
              ...agreed,
              files: [
                ...new Set(
                  candidates.flatMap(({ value }) => (value?.kind === 'path' ? value.files : [])),
                ),
              ],
            }
          : agreed,
        filePath,
      ),
    };
  };
  const imported = (
    filePath: string,
    source: string,
    name: string,
    visiting: Set<string>,
    depth: number,
  ): Value | undefined => {
    // Configured repository targets are authoritative even when their module
    // specifier matches a framework package name (e.g. a tsconfig path alias).
    const target = targetFor(filePath, source);
    if (!target) {
      if (moduleTargets.get(`${filePath}\0${source}`)?.length) return undefined;
      return externalFrameworkImport(
        source,
        name,
        source === 'express' && acceptsOptionalParameters?.(filePath),
      );
    }
    if (name === '*') return { kind: 'module', filePath: target };
    if (name === 'require') {
      // `require` of an ES module returns its namespace; only a framework value stands in for it.
      const value = exportValue(target, 'default', visiting, depth + 1).value;
      return value && value.kind !== 'path' ? value : { kind: 'module', filePath: target };
    }
    return exportValue(target, name, visiting, depth + 1).value;
  };
  const member = (
    value: Value | undefined,
    name: string,
    visiting: Set<string>,
    depth: number,
  ): Value | undefined => {
    if (value?.kind === 'factory' && value.framework === 'express') {
      if (name === 'Router') return { ...value, framework: 'router' };
      if (name === 'default') return value;
    }
    if (value?.kind === 'module') {
      if (value.filePath === 'package:hono')
        return name === 'Hono' ? { kind: 'factory', framework: 'hono' } : undefined;
      return exportValue(value.filePath, name, visiting, depth + 1).value;
    }
    return undefined;
  };
  const evaluate = (
    expression: FrameworkExpression,
    filePath: string,
    visiting = new Set<string>(),
    depth = 0,
  ): Value | undefined => {
    if (depth === 0) remainingSteps = MAX_RESOLUTION_STEPS;
    if (--remainingSteps <= 0 || depth > MAX_RESOLUTION_DEPTH) return undefined;
    let value: Value | undefined;
    switch (expression.kind) {
      case 'unknown':
        return undefined;
      case 'handler':
        return { kind: 'handler', ...(expression.fn ? { fn: expression.fn } : {}) };
      case 'path':
        value = { kind: 'path', paths: expression.paths, files: [] };
        break;
      case 'array':
        // A path never flows through an array, so the array is the same value at every depth.
        return {
          kind: 'array',
          elements: expression.elements.map((element) =>
            withoutPaths(evaluate(element, filePath, visiting, depth + 1)),
          ),
        };
      case 'binding': {
        if (invalidBindings.has(expression.id) || visiting.has(expression.id)) return undefined;
        const cached = cache.get(expression.id);
        if (cached) {
          value = cached;
          break;
        }
        const binding = bindings.get(expression.id);
        if (!binding || binding.values.length !== 1) return undefined;
        value = evaluate(
          binding.values[0],
          binding.filePath,
          new Set(visiting).add(expression.id),
          depth + 1,
        );
        if (value?.kind === 'path' && binding.values[0].kind !== 'import') {
          // A path flows only through module-scope `const` declarations and imports of them, and
          // the outermost declaration names it: `const A = B` is a constant of its own.
          value = constantIds.has(expression.id) ? { ...value, origin: expression.id } : undefined;
        }
        if (value) cache.set(expression.id, value);
        break;
      }
      case 'import':
        value = imported(filePath, expression.source, expression.name, visiting, depth + 1);
        break;
      case 'member':
        value = member(
          evaluate(expression.object, filePath, visiting, depth + 1),
          expression.name,
          visiting,
          depth + 1,
        );
        break;
      case 'call': {
        // A fluent call's receiver can itself be a call chain. Evaluate it once
        // for both member lookup and fluent propagation to avoid exponential work.
        const memberCallee = expression.callee.kind === 'member' ? expression.callee : undefined;
        const receiver = memberCallee
          ? evaluate(memberCallee.object, filePath, visiting, depth + 2)
          : undefined;
        const callee = memberCallee
          ? member(receiver, memberCallee.name, visiting, depth + 2)
          : evaluate(expression.callee, filePath, visiting, depth + 1);
        if (remainingSteps <= 0 || (callee && invalidValues.has(keyOf(callee)))) return undefined;
        if (callee?.kind === 'factory' && (callee.framework !== 'hono' || expression.construct)) {
          const allocation: FrameworkAllocation = {
            id: expression.id,
            optionalParameters: callee.optionalParameters,
            kind: callee.framework === 'express' ? 'app' : callee.framework,
          };
          value = { kind: 'instance', allocation };
          if (!invalidValues.has(keyOf(value))) allocations.set(allocation.id, allocation);
        } else if (memberCallee && !expression.construct) {
          const method = memberCallee.name;
          const paths = instanceCallPaths(
            receiver,
            expression.paths ??
              (method === 'route' ? chainPaths(expression, filePath, visiting, depth) : null),
          );
          if (
            receiver?.kind === 'instance' &&
            receiver.allocation.kind !== 'hono' &&
            method === 'route' &&
            paths
          ) {
            value = {
              kind: 'builder',
              id: expression.id,
              receiverId: receiver.allocation.id,
              paths,
            };
          } else if (
            receiver?.kind === 'builder' &&
            VERBS.has(method) &&
            expression.argumentCount >= 1
          )
            value = receiver;
          else if (
            receiver?.kind === 'instance' &&
            chainContinues(
              expression.paths ?? chainPaths(expression, filePath, visiting, depth),
              receiver.allocation,
            ) &&
            ((VERBS.has(method) && expression.argumentCount >= 2) ||
              (method === 'use' && expression.argumentCount >= 1))
          )
            value = receiver;
        }
      }
    }
    value = through(value, filePath);
    const result =
      value && remainingSteps > 0 && !invalidValues.has(keyOf(value)) ? value : undefined;
    return depth === 0 && !allowPaths ? withoutPaths(result) : result;
  };

  const flatten = (value: Value | undefined): (Value | undefined)[] =>
    value?.kind === 'array' ? value.elements.flatMap(flatten) : [value];
  // Resolve all targets before poisoning any value: invalidating a namespace
  // must not hide a later mutation of another Router exported by that module.
  const mutatedValues = files.flatMap((file) =>
    file.mutations.map((mutation) => evaluate(mutation, file.filePath)),
  );
  // Retain proven incoming mounts before invalidation. An uncertain parent
  // cannot justify a path, but its child must not become a standalone Router.
  const uncertainMounts = new Map<FrameworkCallFact, FrameworkMount[]>();
  if (mutatedValues.some((value) => value !== undefined))
    for (const file of files)
      for (const call of file.calls) {
        if (call.method !== 'use') continue;
        const parent = evaluate(call.receiver, file.filePath);
        if (parent?.kind !== 'instance' || parent.allocation.kind === 'hono') continue;
        const mounts: FrameworkMount[] = [];
        for (const argument of call.arguments)
          for (const child of flatten(evaluate(argument, file.filePath)))
            if (child?.kind === 'instance' && child.allocation.kind !== 'hono')
              mounts.push({
                parentId: parent.allocation.id,
                childId: child.allocation.id,
                prefixes: null,
              });
        if (mounts.length) uncertainMounts.set(call, mounts);
      }
  for (const value of mutatedValues)
    if (value) {
      invalidValues.add(keyOf(value));
      if (value.kind === 'factory' && value.framework === 'express')
        invalidValues.add(keyOf({ ...value, framework: 'router' }));
    }
  cache.clear();
  allocations.clear();

  // Cross-file route constants (#4111 follow-up). A registration may read a module-scope constant
  // another file declares, through an ES import, only when that file (and every file the value is
  // re-exported through) has run to completion before the registration's file runs: none of them
  // can reach the importer again (an import cycle), load a module no specifier names, or publish
  // through CommonJS, and no code can write to their module namespace.
  /** Files whose exports some code may rewrite: a mutated or escaping namespace or `require` result. */
  let poisonedFiles: Set<string> | undefined;
  const poisoned = (): ReadonlySet<string> => {
    if (poisonedFiles) return poisonedFiles;
    const found = new Set<string>();
    // The module namespace an expression is rooted in, through aliases and members. A named import
    // is a value, not the namespace: passing a path constant to a call writes nothing.
    // Each binding is followed once: aliases can fan out to every earlier one.
    const followed = new Set<string>();
    const roots = (expression: FrameworkExpression, filePath: string, depth: number): void => {
      if (depth > MAX_RESOLUTION_DEPTH) return;
      if (expression.kind === 'import') {
        if (!NAMESPACE_NAMES.has(expression.name)) return;
        for (const target of targetsOf(filePath, expression.source)) found.add(target);
      } else if (expression.kind === 'member') roots(expression.object, filePath, depth + 1);
      else if (expression.kind === 'binding' && !followed.has(expression.id)) {
        followed.add(expression.id);
        const binding = bindings.get(expression.id);
        if (binding) for (const value of binding.values) roots(value, binding.filePath, depth + 1);
      }
    };
    for (const file of files)
      for (const expression of [...file.mutations, ...(file.escapes ?? [])]) {
        roots(expression, file.filePath, 0);
        const value = evaluate(expression, file.filePath);
        if (value?.kind === 'module') found.add(value.filePath);
      }
    poisonedFiles = found;
    return found;
  };
  // The module graph, computed once: which files sit in an import cycle, and which can run a module
  // the graph does not show. A file in a cycle may be read before it has run, whichever file starts
  // the cycle, so none of its constants is settled for another file.
  let moduleGraph: { cyclic: ReadonlySet<string>; opaque: ReadonlySet<string> } | undefined;
  const graph = () => {
    if (moduleGraph) return moduleGraph;
    const index = new Map(files.map((file, position) => [file.filePath, position]));
    const selfLoop = new Set<number>();
    const opaqueNode = files.map((file) => !file.moduleSources || !!file.dynamicLoads);
    const edges = files.map((file, position) =>
      (file.moduleSources ?? []).flatMap((source) => {
        const targets = targetsOf(file.filePath, source);
        // Without a classifier, an unresolved specifier or a file without facts may run anything.
        if (
          targets.length > 1 ||
          (!targets.length && (modules?.mayBeLocal(file.filePath, source) ?? true))
        )
          opaqueNode[position] = true;
        return targets.flatMap((target) => {
          const next = index.get(target);
          if (next === undefined) {
            if (modules?.runsCode(target) ?? true) opaqueNode[position] = true;
            return [];
          }
          if (next === position) selfLoop.add(position);
          return [next];
        });
      }),
    );
    const { sccOf, sccMembers } = tarjanScc(edges);
    // Tarjan numbers a component after every component it reaches.
    const opaqueScc = sccMembers.map(() => false);
    sccMembers.forEach((members, scc) => {
      opaqueScc[scc] = members.some(
        (node) => opaqueNode[node] || edges[node].some((next) => opaqueScc[sccOf[next]]),
      );
    });
    const cyclic = new Set<string>();
    const opaque = new Set<string>();
    files.forEach((file, node) => {
      if (sccMembers[sccOf[node]].length > 1 || selfLoop.has(node)) cyclic.add(file.filePath);
      if (opaqueScc[sccOf[node]]) opaque.add(file.filePath);
    });
    moduleGraph = { cyclic, opaque };
    return moduleGraph;
  };
  /** Whether a file has run to completion before any code of `importer`, which imports it, runs. */
  const settledBefore = (filePath: string, importer: string): boolean => {
    if (filePath === importer) return true;
    const file = byFile.get(filePath);
    if (!file?.moduleSources || file.commonJsExports) return false;
    if (invalidValues.has(`module:${filePath}`) || poisoned().has(filePath)) return false;
    // The importer imports this file, so a file that reaches the importer shares its cycle.
    const { cyclic, opaque } = graph();
    return !cyclic.has(filePath) && !opaque.has(filePath);
  };
  /**
   * Whether a function body of `filePath` runs only after the file's imports have run: a hoisted
   * function can be called from inside an import cycle, or from a module the graph does not show.
   */
  const runsAfterImports = (filePath: string): boolean => {
    const { cyclic, opaque } = graph();
    return !cyclic.has(filePath) && !opaque.has(filePath);
  };
  /** An imported path a call reads, when every file it was read through has settled. */
  const settledPath = (
    argument: FrameworkExpression,
    filePath: string,
    deferred: boolean,
    read: () => Value | undefined,
  ): FrameworkPaths | null => {
    if (!readsEsImport(argument) || (deferred && !runsAfterImports(filePath))) return null;
    const value = read();
    // `files` starts with the declaring file. A file that imports its own constant reads it
    // before its declaration has run, which throws.
    return value?.kind === 'path' &&
      value.files[0] !== filePath &&
      value.files.every((file) => settledBefore(file, filePath))
      ? value.paths
      : null;
  };
  /** Whether a path argument reads an ES import: a named or default binding, or a namespace member. */
  const readsEsImport = (expression: FrameworkExpression | undefined): boolean => {
    const namespaceMember = expression?.kind === 'member';
    const root = namespaceMember ? expression.object : expression;
    if (root?.kind !== 'binding' || invalidBindings.has(root.id)) return false;
    const values = bindings.get(root.id)?.values;
    if (values?.length !== 1 || values[0].kind !== 'import') return false;
    const { name } = values[0];
    return namespaceMember ? name === '*' : !NAMESPACE_NAMES.has(name);
  };
  /** The path a registration reads from another file's constant, when it is settled. */
  const importedPaths = (call: FrameworkCallFact, filePath: string): FrameworkPaths | null => {
    if (call.paths || !(VERBS.has(call.method) || call.method === 'use')) return call.paths;
    // Two spellings of one name (`USERS`, `\u0055SERS`) may not be one binding.
    if (call.arguments.length < 2 || call.pathAmbiguous) return null;
    return settledPath(call.arguments[0], filePath, !!call.deferred, () => {
      allowPaths = true;
      try {
        return evaluate(call.arguments[0], filePath);
      } finally {
        allowPaths = false;
      }
    });
  };
  pathsReady = true;

  // One call-site hop (#3487): a registration whose receiver, path or mounted
  // child is a parameter of a named function takes that argument from each
  // call of the function. A site argument that is itself a parameter does not
  // resolve, so forwarding never chains, and a reassigned parameter is null.
  const parameterOf = new Map<string, { fn: string; index: number }>();
  /** The names each function is bound or exported under, for the call-site filter below. */
  const fnNames = new Map<string, Set<string>>();
  for (const file of files)
    for (const { name, value } of [
      ...file.bindings.map(({ id, value }) => ({
        name: id.slice(id.lastIndexOf('\0') + 1),
        value,
      })),
      ...file.exports,
    ])
      if (value.kind === 'handler' && value.fn) {
        value.params?.forEach((param, index) => {
          if (param && !invalidBindings.has(param))
            parameterOf.set(param, { fn: value.fn!, index });
        });
        fnNames.set(value.fn, (fnNames.get(value.fn) ?? new Set()).add(name));
      }
  // `export { mountRoutes as setup }` exports the binding: callers know `setup`.
  for (const file of files)
    for (const { name, value } of file.exports) {
      const bound = value.kind === 'binding' ? bindings.get(value.id)?.values : undefined;
      const fn = bound?.length === 1 && bound[0].kind === 'handler' ? bound[0].fn : undefined;
      if (fn) fnNames.set(fn, (fnNames.get(fn) ?? new Set()).add(name));
    }
  const parameter = (expression: FrameworkExpression | undefined) =>
    expression?.kind === 'binding' ? parameterOf.get(expression.id) : undefined;
  // Only calls that can reach a function registering on its parameters are
  // evaluated: resolving every helper call in a large repo is the cost cliff.
  const forwardingNames = new Set<string>();
  for (const file of files)
    for (const call of file.calls)
      for (const expression of [call.receiver, ...call.arguments]) {
        const fn = parameter(expression)?.fn;
        for (const name of (fn && fnNames.get(fn)) ?? []) forwardingNames.add(name);
      }
  /** Local and imported names a callee may be known by (`import { a as b }` gives both). */
  const calleeNames = (callee: FrameworkExpression): string[] =>
    callee.kind === 'binding'
      ? [
          callee.id.slice(callee.id.lastIndexOf('\0') + 1),
          ...(bindings.get(callee.id)?.values ?? []).flatMap((value) =>
            value.kind === 'import' ? [value.name] : [],
          ),
        ]
      : callee.kind === 'import' || callee.kind === 'member'
        ? [callee.name]
        : [];
  const sitesOf = new Map<
    string,
    { filePath: string; arguments: FrameworkExpression[]; paths: (FrameworkPaths | null)[] }[]
  >();
  for (const file of files)
    for (const invocation of forwardingNames.size ? file.invocations : []) {
      if (!calleeNames(invocation.callee).some((name) => forwardingNames.has(name))) continue;
      const callee = evaluate(invocation.callee, file.filePath);
      if (callee?.kind !== 'handler' || !callee.fn) continue;
      const sites = sitesOf.get(callee.fn) ?? [];
      sites.push({ filePath: file.filePath, ...invocation });
      sitesOf.set(callee.fn, sites);
    }
  interface Target {
    receiver: Value | undefined;
    paths: FrameworkPaths | null;
    /** Evaluates an argument of the call, through the site for a forwarded parameter. */
    argument: (expression: FrameworkExpression) => Value | undefined;
  }
  /** Receiver, paths and arguments per call site, or undefined when nothing is forwarded. */
  const forwardedTargets = (call: FrameworkCallFact, filePath: string): Target[] | undefined => {
    const pathParam = call.paths ? undefined : parameter(call.arguments[0]);
    // The receiver, the path or any argument (a mounted child) may be forwarded;
    // all of them must come from the same function.
    const fns = new Set(
      [call.receiver, ...call.arguments].flatMap((expression) => parameter(expression)?.fn ?? []),
    );
    const [fn] = fns;
    const sites = fn ? sitesOf.get(fn) : undefined;
    // No call site proves an argument: evaluate the call as written, which keeps
    // an unknown mount path suppressing its child router (no invented root).
    if (!fn || !sites || fns.size > 1) return undefined;
    // A path that is not a parameter is the same at every site: read it as the call is written,
    // including from a constant another file declares.
    const writtenPaths = call.paths || pathParam ? null : importedPaths(call, filePath);
    return sites.map((site) => {
      const fromSite = (expression: FrameworkExpression | undefined) => {
        const forwarded = parameter(expression);
        return forwarded?.fn === fn
          ? evaluate(site.arguments[forwarded.index] ?? { kind: 'unknown' }, site.filePath)
          : expression && evaluate(expression, filePath);
      };
      return {
        receiver: fromSite(call.receiver),
        paths: call.paths ?? (pathParam ? (site.paths[pathParam.index] ?? null) : writtenPaths),
        argument: fromSite,
      };
    });
  };

  const result: ResolvedFrameworkRoutes = { allocations: [], registrations: [], mounts: [] };
  for (const file of files) {
    for (const binding of file.bindings)
      evaluate({ kind: 'binding', id: binding.id }, file.filePath);
    for (const call of file.calls)
      for (const target of forwardedTargets(call, file.filePath) ?? [
        {
          receiver: evaluate(call.receiver, file.filePath),
          paths: importedPaths(call, file.filePath),
          argument: (expression: FrameworkExpression) => evaluate(expression, file.filePath),
        },
      ])
        register(file.filePath, call, target);
  }
  result.allocations = [...allocations.values()];
  return result;

  function register(
    filePath: string,
    call: FrameworkCallFact,
    { receiver, paths: callPaths, argument }: Target,
  ): void {
    if (!receiver) {
      result.mounts.push(...(uncertainMounts.get(call) ?? []));
      return;
    }
    if (
      call.method === 'use' &&
      receiver.kind === 'instance' &&
      receiver.allocation.kind !== 'hono'
    ) {
      const values = call.arguments.flatMap((expression) => flatten(argument(expression)));
      // An invalidated argument can hide a known child even when its parent
      // still resolves. Keep that incoming edge without asserting a path.
      if (values.some((value) => value === undefined))
        result.mounts.push(...(uncertainMounts.get(call) ?? []));
      const first = values[0];
      // Only a call with no path argument (`app.use(child)`) mounts at the root. A path that is
      // written but cannot be read for this framework withholds the child's routes.
      const startsWithMiddleware =
        first?.kind === 'handler' ||
        (first?.kind === 'instance' && first.allocation.kind !== 'hono');
      let prefixes: string[] | null = null;
      if (callPaths) prefixes = pathsFor(callPaths, receiver.allocation) ?? null;
      else if (startsWithMiddleware) prefixes = [''];
      for (const child of values)
        if (child?.kind === 'instance' && child.allocation.kind !== 'hono') {
          result.mounts.push({
            parentId: receiver.allocation.id,
            childId: child.allocation.id,
            prefixes,
          });
        }
      return;
    }
    if (!VERBS.has(call.method)) return;
    const builder = receiver.kind === 'builder';
    if (receiver.kind !== 'instance' && !builder) return;
    if (call.arguments.length < (builder ? 1 : 2)) return;
    // A server registration stays a registration even if its path or mount is withheld.
    if (call.methodSite) registrationSites?.add(registrationSiteKey(filePath, call.methodSite));
    const paths = builder ? receiver.paths : pathsFor(callPaths, receiver.allocation);
    if (!paths) return;
    const framework =
      receiver.kind === 'instance' && receiver.allocation.kind === 'hono' ? 'hono' : 'express';
    // The shared symbol model resolves a bare name only within this file.
    // Retain that evidence only for the exact lexical callable declaration;
    // parameters, imported aliases and unknown values must not borrow a
    // same-named function elsewhere in the file. An inline handler names
    // itself.
    const handler = call.arguments.at(-1);
    const handlerBinding = handler?.kind === 'binding' ? bindings.get(handler.id) : undefined;
    const handlerName =
      call.handlerName &&
      (handler?.kind === 'handler' ||
        (handlerBinding?.filePath === filePath &&
          handlerBinding.values.length === 1 &&
          handlerBinding.values[0].kind === 'handler' &&
          handler?.kind === 'binding' &&
          evaluate(handler, filePath)?.kind === 'handler'))
        ? call.handlerName
        : undefined;
    const receiverId = builder ? receiver.receiverId : receiver.allocation.id;
    const site = builder ? builders.get(receiver.id) : { filePath, position: call.position };
    // A saved builder reserves its slot on creation, but the verb may be guarded separately.
    const headOrder =
      framework === 'express' &&
      (call.method === 'get' || call.method === 'head') &&
      call.position &&
      site?.filePath === filePath &&
      site.position?.block === call.position.block
        ? {
            stack: `${receiverId}\0${site.filePath}\0${site.position.block}`,
            offset: site.position.offset,
          }
        : undefined;
    for (const routePath of paths)
      result.registrations.push({
        receiverId,
        framework,
        route: {
          frameworkCall: call,
          ...(headOrder && { headOrder }),
          filePath,
          routePath,
          httpMethod: call.method === 'all' ? '*' : call.method.toUpperCase(),
          decoratorName: `${framework}.${call.method}`,
          lineNumber: call.lineNumber,
          ...(handlerName ? { handlerName } : {}),
        },
      });
  }
}
