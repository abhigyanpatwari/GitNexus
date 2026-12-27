import path from 'node:path';
import { compareCodeUnits } from '../../src/lib/utils.js';
import { BASELINE_INITIALIZATION_CYCLES, UPPER_LAYERS } from './import-boundary-baseline.js';
import {
  describeCycle,
  layerOf,
  resolveRelative,
  type linkImports,
} from './source-import-graph.js';

type Imports = ReturnType<typeof linkImports> & { unparsed?: boolean };
export type Edit = { start: number; end: number; text: string };
export interface Cut {
  source: string;
  target: string;
  cycles: string[][];
  protected: boolean;
  edits?: Edit[];
}

const key = (source: string, target: string) => `${source}\0${target}`;

/** Redirect only through a module consisting entirely of named re-exports.
 * Its only runtime dependencies must be the importer and the new destination.
 */
function redirect(
  { source, target }: Cut,
  files: ReadonlyMap<string, Imports>,
  cyclic: ReadonlyMap<string, Cut>,
) {
  const exports = files.get(target)?.sites.filter((s) => s.kind === 'static') ?? [];
  const destination = exports.find((s) => s.target !== source)?.target;
  if (!destination || !files.has(destination) || files.get(destination)?.unparsed) return;
  if (!/\.m?ts$/.test(destination) || /\.d\.m?ts$/.test(destination)) return;
  if (exports.some((s) => !s.forwarded || (s.target !== source && s.target !== destination)))
    return;
  // source -> target is cyclic. A return path from destination to source would
  // also put target -> destination on a cycle, including an accepted one.
  if (cyclic.has(key(target, destination))) return;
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
      const cut: Cut = edges.get(id) ?? { source, target, cycles: [], protected: false };
      if (baseline) cut.protected = true;
      else cut.cycles.push(cycle);
      edges.set(id, cut);
    }
  }
  return edges;
}

/** Pick a feedback edge per new cycle. Prefer a verified rewrite, then the
 * edge shared by the most cycles. Stable ties keep every editor in agreement.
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
  return { cycles: chosen, candidates };
}
