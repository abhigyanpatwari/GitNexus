import path from 'node:path';
import { compareCodeUnits } from '../../src/lib/utils.js';
import { BASELINE_INITIALIZATION_CYCLES, UPPER_LAYERS } from './import-boundary-baseline.js';
import {
  describeCycle,
  layerOf,
  resolveRelative,
  type linkImports,
} from './source-import-graph.js';

type Imports = ReturnType<typeof linkImports>;
export type Edit = { start: number; end: number; text: string };
export interface Cut {
  source: string;
  target: string;
  cycles: string[][];
  shortestCycle: number;
  protected: boolean;
  edits?: Edit[];
}

const key = (source: string, target: string) => `${source}\0${target}`;

/** Redirects can reorder initialization, even across a transitive top-level
 * await. Extractions can drop it altogether. Stop at the caller if it still runs.
 */
export function canSkipInitialization(
  files: ReadonlyMap<string, Imports>,
  target: string,
  caller?: { file: string; before: number },
) {
  const pending = new Set([target]);
  // A later import can move a builtin's first load past an intervening module.
  const alreadyLoaded =
    caller &&
    new Set(
      files
        .get(caller.file)
        ?.startupBuiltins.filter((load) => load.start < caller.before)
        .map((load) => load.name),
    );
  for (const file of pending) {
    if (file === caller?.file) continue;
    const entry = files.get(file);
    if (!entry?.declarationsOnly || entry.unresolvedSpecifiers.length) return false;
    // An extraction must not drop even a builtin's only load (e.g. node:sqlite).
    if (alreadyLoaded && entry.builtins.some((name) => !alreadyLoaded.has(name))) return false;
    for (const edge of entry.edges) {
      if (edge.kind === 'static') pending.add(edge.target);
    }
  }
  return true;
}

/** Redirect only through a module consisting entirely of named re-exports.
 * Its only runtime dependencies must be the importer and the new destination.
 */
function redirect(
  { source, target }: Cut,
  files: ReadonlyMap<string, Imports>,
  cyclic: ReadonlyMap<string, Cut>,
) {
  const exports = files.get(target)?.sites.filter((s) => s.kind === 'static') ?? [];
  // A consumer can enter through the barrel itself. If it loads the caller
  // first, a direct import would reverse the two modules' initialization order.
  const destination = exports[0]?.target;
  if (!destination || destination === source) return;
  if (!/\.m?ts$/.test(destination) || /\.d\.m?ts$/.test(destination)) return;
  if (exports.some((s) => !s.forwarded || (s.target !== source && s.target !== destination)))
    return;
  // source -> target is cyclic. A return path from destination to source would
  // also put target -> destination on a cycle, including an accepted one.
  if (cyclic.has(key(target, destination))) return;
  if (!canSkipInitialization(files, destination)) return;
  if ([target, destination].some((file) => UPPER_LAYERS.includes(layerOf(file)))) return;
  const names = new Set(
    exports.filter((s) => s.target === destination).flatMap((s) => s.forwarded),
  );
  const relative = path.posix
    .relative(path.posix.dirname(source), destination)
    .replace(/\.(m?)ts$/, '.$1js');
  const text = relative.startsWith('../') ? relative : `./${relative}`;
  if (/^[\w@./-]+$/.test(text)) return { destination, names, text };
}

/** Every static occurrence must be rewritten together or the edge survives. */
function editsFor(
  cut: Cut,
  files: ReadonlyMap<string, Imports>,
  cyclic: ReadonlyMap<string, Cut>,
  root: string,
  sources: ReadonlySet<string>,
): Edit[] | undefined {
  const { source, target } = cut;
  const sites = files.get(source)?.sites.filter((s) => s.kind === 'static' && s.target === target);
  if (!sites?.length) return;
  if (source === target) {
    // Keep module scope. A following `from(...)` could extend an unterminated export.
    const edits: Edit[] = [];
    for (const { bareImport } of sites) {
      if (!bareImport) return;
      edits.push({ ...bareImport, text: 'export {};' });
    }
    return edits;
  }
  const direct = redirect(cut, files, cyclic);
  if (!direct || resolveRelative(root, source, direct.text, sources) !== direct.destination) return;
  if (!sites.every((s) => s.imported?.every((name) => direct.names.has(name)))) return;
  return sites.map((s) => ({ start: s.start + 1, end: s.end - 1, text: direct.text }));
}

function cyclicEdges(cycles: string[][]) {
  const accepted = new Set(BASELINE_INITIALIZATION_CYCLES);
  const edges = new Map<string, Cut>();
  for (const cycle of cycles) {
    const baseline = accepted.has(describeCycle(cycle));
    for (let i = 1; i < cycle.length; i++) {
      const source = cycle[i - 1];
      const target = cycle[i];
      const id = key(source, target);
      const cut: Cut = edges.get(id) ?? {
        source,
        target,
        cycles: [],
        shortestCycle: Infinity,
        protected: false,
      };
      if (baseline) cut.protected = true;
      else {
        cut.cycles.push(cycle);
        cut.shortestCycle = Math.min(cut.shortestCycle, cycle.length - 1);
      }
      edges.set(id, cut);
    }
  }
  return edges;
}

/** Prefer verified rewrites and avoid accepted edges. Shorter cycles have
 * fewer alternatives, so prioritize them before comparing total coverage.
 */
export function planCycleFixes(
  cycles: string[][],
  files: ReadonlyMap<string, Imports>,
  root: string,
  sources: ReadonlySet<string>,
) {
  const edges = cyclicEdges(cycles);
  const candidates = [...edges.values()].filter((edge) => edge.cycles.length);
  for (const cut of candidates) {
    if (!cut.protected) cut.edits = editsFor(cut, files, edges, root, sources);
  }
  candidates.sort(
    (a, b) =>
      Number(!!b.edits) - Number(!!a.edits) ||
      Number(a.protected) - Number(b.protected) ||
      a.shortestCycle - b.shortestCycle ||
      b.cycles.length - a.cycles.length ||
      compareCodeUnits(a.source, b.source) ||
      compareCodeUnits(a.target, b.target),
  );
  // Start with all edges and discard the least desirable first. Keep an edge
  // only if a cycle would otherwise lose its last cut. Each retained edge is
  // then necessary, even when several overlapping cycles share the same cuts.
  const counts = new Map<string[], number>();
  const remaining = (cycle: string[]) => counts.get(cycle) ?? cycle.length - 1;
  const chosen = new Map<string[], Cut>();
  for (let i = candidates.length - 1; i >= 0; i--) {
    const cut = candidates[i];
    if (cut.cycles.some((cycle) => remaining(cycle) === 1)) {
      for (const cycle of cut.cycles) chosen.set(cycle, cut);
    } else {
      for (const cycle of cut.cycles) counts.set(cycle, remaining(cycle) - 1);
    }
  }

  // An eager read can see a const earlier or later after extraction. Follow
  // cyclic edges to cover the entire component, including accepted cycles.
  function extractionCandidates() {
    const eager = new Set<string>();
    for (const { source } of edges.values()) {
      if (!files.get(source)?.declarationsOnly) eager.add(source);
    }
    for (const file of eager) {
      for (const { kind, target } of files.get(file)?.edges ?? []) {
        if (kind === 'static' && edges.has(key(file, target))) eager.add(target);
      }
    }
    return candidates.filter((cut) => !eager.has(cut.source));
  }
  return { cycles: chosen, extractionCandidates };
}
