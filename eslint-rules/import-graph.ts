/**
 * The import graph behind `import-layer-boundary` and `no-static-import-cycle`.
 *
 * ESLint checks one file at a time, but both checks need every file's imports.
 * This module scans the whole source tree with the same TypeScript scanner and
 * baseline the Vitest gate uses (gitnexus/tools/import-graph/), then keeps it fresh
 * for long-running editor processes:
 * - the linted file is checked from its live text, without storing that text,
 *   so unsaved edits never leak into other files' results;
 * - every REFRESH_MS, files changed on disk are re-read, and all files are
 *   re-read when one is added or removed, since that can change any resolution.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Rule } from 'eslint';
import type { JSONSchema4 } from 'json-schema';
import type * as Scanner from '../gitnexus/tools/import-graph/source-import-graph.ts';
import type * as Baseline from '../gitnexus/tools/import-graph/import-boundary-baseline.ts';

const gitnexusDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'gitnexus');
const SOURCE_ROOT = path.join(gitnexusDir, 'src');
/** How often, at most, files are re-checked on disk. */
export const REFRESH_MS = 2000;

// Loaded up front because rules are synchronous. A failed load only fails
// when a rule runs, so linting other packages works without gitnexus installed.
let scanner: typeof Scanner;
let baseline: typeof Baseline;
let loadError: Error | undefined;
try {
  const { tsImport } = createRequire(path.join(gitnexusDir, 'package.json'))('tsx/esm/api');
  const tools = path.join(gitnexusDir, 'tools', 'import-graph');
  scanner = await tsImport(path.join(tools, 'source-import-graph.ts'), import.meta.url);
  baseline = await tsImport(path.join(tools, 'import-boundary-baseline.ts'), import.meta.url);
} catch (cause) {
  loadError = new Error(
    'import boundary rules need the gitnexus packages: run `npm ci` in gitnexus/',
    { cause },
  );
}

/** The option both rules take: the source tree to scan, gitnexus/src by default. */
export const rootOption: JSONSchema4 = {
  type: 'object',
  properties: { root: { type: 'string' } },
  additionalProperties: false,
};

/** The real path, so a checkout opened through a symlink matches the scan; a new file's folder is resolved instead. */
function realPath(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    const dir = path.dirname(file);
    return dir === file ? file : path.join(realPath(dir), path.basename(file));
  }
}

type SourceImport = Scanner.SourceImport;
type FileImports = ReturnType<typeof Scanner.importsOfFile>;

/** A saved file's text, mtime and imports. */
interface CacheEntry extends FileImports {
  mtimeMs: number;
  text: string;
  unparsed: boolean;
  jsonImports: { target: string; exists: boolean }[];
}

/** Layer violations and cycles the baseline does not list, with the paths that reach them. */
interface Analysis {
  edges: SourceImport[];
  outgoing: Map<string, string[]>;
  lowerFiles: string[];
  fromLower: Set<string>;
  layer: SourceImport[];
  cycles: string[][];
}

interface DiskGraph {
  byFile: Map<string, CacheEntry>;
  sourceFiles: Set<string>;
  checkedAt: number;
  analysis?: Analysis;
}

/** Per source root: each file's saved text, mtime and imports, and their analysis. */
const diskGraphs = new Map<string, DiskGraph>();

function cacheEntry(
  root: string,
  file: string,
  text: string,
  mtimeMs: number,
  sourceFiles: ReadonlySet<string>,
): CacheEntry {
  let imports: FileImports;
  let unparsed = false;
  try {
    imports = scanner.importsOfFile(root, file, text, sourceFiles);
  } catch (error) {
    // A syntax error in a saved file must not abort linting every other file;
    // any other scanner error is a bug and still throws.
    // It gets ESLint's parse error itself, and its importers an `unparsed` report.
    if ((error as { code?: string } | null)?.code !== 'BABEL_PARSER_SYNTAX_ERROR') throw error;
    imports = { edges: [], unresolvedSpecifiers: [], kinds: new Map() };
    unparsed = true;
  }
  // JSON files are not listed, so their adds and deletes show only here.
  const jsonImports = [
    ...imports.edges.map((e) => e.target),
    ...imports.unresolvedSpecifiers
      .filter((s) => s !== scanner.COMPUTED_IMPORT && s !== scanner.COMPUTED_REQUIRE)
      .map((s) => path.posix.join(path.posix.dirname(file), s))
      // An extensionless require() would find `<path>.json` once it exists.
      .flatMap((target) => [target, `${target}.json`]),
  ]
    .filter((target) => target.endsWith('.json'))
    .map((target) => ({ target, exists: existsSync(path.join(root, target)) }));
  return { mtimeMs, text, unparsed, jsonImports, ...imports };
}

/** Whether a JSON file a cached entry imports was added or deleted since it was read. */
const jsonImportsChanged = (root: string, entry: CacheEntry): boolean =>
  entry.jsonImports.some(({ target, exists }) => existsSync(path.join(root, target)) !== exists);

function refreshFromDisk(graph: DiskGraph, root: string): void {
  const files = scanner.listSourceFiles(root);
  const sameFiles =
    files.length === graph.sourceFiles.size && files.every((f) => graph.sourceFiles.has(f));
  if (!sameFiles) {
    graph.sourceFiles = new Set(files);
    graph.byFile.clear();
  }
  for (const file of files) {
    const full = path.join(root, file);
    const { mtimeMs } = statSync(full);
    const cached = graph.byFile.get(file);
    if (cached?.mtimeMs === mtimeMs && !jsonImportsChanged(root, cached)) continue;
    graph.byFile.set(
      file,
      cacheEntry(root, file, readFileSync(full, 'utf8'), mtimeMs, graph.sourceFiles),
    );
    graph.analysis = undefined;
  }
  graph.checkedAt = Date.now();
}

function diskGraph(root: string): DiskGraph {
  let graph = diskGraphs.get(root);
  if (!graph) {
    graph = { byFile: new Map(), sourceFiles: new Set(), checkedAt: 0 };
    diskGraphs.set(root, graph);
  }
  if (Date.now() - graph.checkedAt > REFRESH_MS) refreshFromDisk(graph, root);
  return graph;
}

/** Layer violations and cycles the baseline does not list. */
function analyse(edges: SourceImport[]): Analysis {
  const acceptedEdges = new Set(baseline.BASELINE_LAYER_VIOLATIONS);
  const acceptedCycles = new Set(baseline.BASELINE_INITIALIZATION_CYCLES);
  const outgoing = new Map<string, string[]>();
  for (const { source, target } of edges) {
    outgoing.set(source, [...(outgoing.get(source) ?? []), target]);
  }
  const lowerFiles = [...outgoing.keys()].filter((f) => inLayer(f, [baseline.LOWER_LAYER]));
  return {
    edges,
    outgoing,
    lowerFiles,
    // Every file a path out of the lower layer can pass through.
    fromLower: reachableBelowUpper(outgoing, lowerFiles),
    layer: scanner
      .findLayerViolations(edges, baseline.LOWER_LAYER, baseline.UPPER_LAYERS)
      .filter((e) => !acceptedEdges.has(scanner.describeEdge(e))),
    cycles: scanner
      .findInitializationCycles(edges)
      .filter((files) => !acceptedCycles.has(scanner.describeCycle(files))),
  };
}

const inLayer = (file: string, layers: readonly string[]): boolean =>
  layers.includes(scanner.layerOf(file));

/** Files reachable from `from` without entering an upper layer or the one file `skip`, `from` included. */
function reachableBelowUpper(
  outgoing: Map<string, string[]>,
  from: string[],
  skip?: string,
): Set<string> {
  const reached = new Set(from);
  const queue = [...reached];
  for (const current of queue) {
    for (const next of outgoing.get(current) ?? []) {
      if (reached.has(next) || next === skip || inLayer(next, baseline.UPPER_LAYERS)) continue;
      reached.add(next);
      queue.push(next);
    }
  }
  return reached;
}

/**
 * For a file on a path out of the lower layer: each of its imports that leaves
 * for a neutral folder and leads, without entering an upper layer, to a new
 * layer violation. Flags every hop of the path; an import into the lower
 * layer is left to the lower-layer file it reaches.
 */
function hopsToViolations(analysis: Analysis, file: string): [string, SourceImport][] {
  const { LOWER_LAYER, UPPER_LAYERS } = baseline;
  if (analysis.layer.length === 0 || !analysis.fromLower.has(file)) return [];
  const hops: [string, SourceImport][] = [];
  for (const start of new Set(analysis.outgoing.get(file) ?? [])) {
    if (inLayer(start, [LOWER_LAYER, ...UPPER_LAYERS])) continue;
    // The lower layer must reach `file` without passing `start`, and `start` the
    // violation without passing `file`: else the hop is a detour around a cycle.
    // shortcut: a detour through a third file (lower > x > file > start > x > server) is still flagged, add a no-repeat path search if such reports show up.
    if (!reachableBelowUpper(analysis.outgoing, analysis.lowerFiles, start).has(file)) continue;
    const reached = reachableBelowUpper(analysis.outgoing, [start], file);
    for (const violation of analysis.layer) {
      if (reached.has(violation.source)) hops.push([start, violation]);
    }
  }
  return hops;
}

/** An imported file and the message data reported on its import; a direct `layer` one adds the edge's kind. */
export type Finding = [target: string, data: Record<string, string>, kind?: Scanner.ImportKind];

export interface ImportGraph {
  file: string;
  layer: Finding[];
  cycles: Finding[];
  unresolved: { specifier: string; accepted: boolean }[];
  unparsed: Finding[];
  resolve: (specifier: string, commonJs?: boolean) => string;
  /** Each load's kind, by its node's source offsets in the live text, as the scanner reads it. */
  kindAt: (start: number, end: number) => Scanner.ImportKind | undefined;
  computedImport: string;
  computedRequire: string;
}

/**
 * What the two rules report in the linted file, from its live text:
 * `layer`, `cycles` and `unparsed` are `[imported file, message data]` pairs
 * (a direct `layer` one adds the edge's import kind),
 * `unresolved` is `{ specifier, accepted }` with `accepted` by the baseline, and `resolve` maps a specifier written
 * in the file to the file it imports, or to itself when it resolves to none.
 * Undefined when the file is outside the scanned tree, or a declaration file tsc skips.
 */
export function importGraphFor(context: Rule.RuleContext): ImportGraph | undefined {
  if (loadError) throw loadError;
  const root = realPath((context.options[0] as { root?: string } | undefined)?.root ?? SOURCE_ROOT);
  const file = path.relative(root, realPath(context.filename)).split(path.sep).join('/');
  if (file.startsWith('..') || path.isAbsolute(file) || !scanner.SOURCE_FILE.test(file)) {
    return undefined;
  }
  const graph = diskGraph(root);
  // tsc skips a declaration file beside its implementation, and so does the scanner.
  if (scanner.isShadowedDeclaration(file, graph.sourceFiles)) return undefined;
  const text = context.sourceCode.text;
  // A new file resolves its own imports too, so a self-import is a cycle; the shared `graph.sourceFiles` stays as is.
  const sourceFiles = graph.sourceFiles.has(file)
    ? graph.sourceFiles
    : new Set([...graph.sourceFiles, file]);

  let analysis: Analysis;
  let own: FileImports;
  const cached = graph.byFile.get(file);
  if (cached?.text === text) {
    own = cached;
    analysis = graph.analysis ??= analyse([...graph.byFile.values()].flatMap((e) => e.edges));
  } else {
    // Unsaved or new file: swap its imports in for this lint only.
    own = scanner.importsOfFile(root, file, text, sourceFiles);
    const saved = [...graph.byFile].flatMap(([name, entry]) => (name === file ? [] : entry.edges));
    analysis = analyse([...saved, ...own.edges]);
  }

  const layer: Finding[] = [
    ...analysis.layer
      .filter((e) => e.source === file)
      .map((e): Finding => [e.target, { edge: scanner.describeEdge(e) }, e.kind]),
    ...hopsToViolations(analysis, file).map(
      ([start, e]): Finding => [start, { edge: scanner.describeEdge(e) }],
    ),
  ];
  // Neither check can follow these, so they hide violations. Counted, as the
  // Vitest gate does: one baseline line excuses one import, the first in the file.
  const accepted = [...baseline.BASELINE_COMPUTED_IMPORTS];
  const unresolved = own.unresolvedSpecifiers.map((specifier) => {
    const index = accepted.indexOf(scanner.describeUnresolved(file, specifier));
    if (index !== -1) accepted.splice(index, 1);
    return { specifier, accepted: index !== -1 };
  });
  // Paths through a saved file that does not parse are unchecked: say so where it is imported.
  const unparsed = [...new Set(own.edges.map((e) => e.target))]
    .filter((target) => graph.byFile.get(target)?.unparsed)
    .map((target): Finding => [target, { file: target }]);
  // A cycle's files repeat the first last, so this file's hop is the import of the next one.
  const cycles = analysis.cycles.flatMap((files): Finding[] => {
    const index = files.indexOf(file);
    return index === -1 ? [] : [[files[index + 1], { cycle: scanner.describeCycle(files) }]];
  });
  // An import that resolves to nothing is keyed by its own specifier, as `unresolved` is.
  // `commonJs`: `import x = require()` or `require()`, resolved by CommonJS rules in any file.
  const resolve = (specifier: string, commonJs?: boolean): string =>
    scanner.resolveRelative(root, file, specifier, sourceFiles, commonJs) ?? specifier;
  return {
    file,
    layer,
    cycles,
    unresolved,
    unparsed,
    resolve,
    kindAt: (start, end) => own.kinds.get(scanner.loadKey(start, end)),
    computedImport: scanner.COMPUTED_IMPORT,
    computedRequire: scanner.COMPUTED_REQUIRE,
  };
}
