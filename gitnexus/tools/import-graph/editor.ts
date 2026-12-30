/**
 * The two import rules share a snapshot of saved files per source root.
 * An unsaved edit only affects the results for its own lint pass.
 */
import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import { planCycleFixes, type Cut, type Edit } from './cycle-fixes.js';
import * as scanner from './source-import-graph.js';
import type { ImportKind, ImportSite, SourceImport } from './source-import-graph.js';

const SOURCE_ROOT = path.resolve(import.meta.dirname, '../../src');

/** The real path, so a checkout opened through a symlink matches the scan; a new file's folder is resolved instead. */
function realPath(file: string): string {
  let current = file;
  let missing = '';
  for (;;) {
    try {
      return path.join(realpathSync.native(current), missing);
    } catch {
      const dir = path.dirname(current);
      if (dir === current) return file;
      missing = path.join(path.basename(current), missing);
      current = dir;
    }
  }
}

type FileImports = ReturnType<typeof scanner.linkImports>;
type Analysis = ReturnType<typeof analyse>;

interface CacheEntry extends FileImports {
  version?: string;
  text: string;
  unparsed: boolean;
}

interface DiskGraph {
  root: string;
  byFile: Map<string, CacheEntry>;
  sourceFiles: Set<string>;
  analysis?: Analysis;
}

const diskGraphs = new Map<string, DiskGraph>();

function fileVersion({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats) {
  return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

/** Read metadata and text from the same file, even if an editor replaces it.
 * Modification time alone misses a checkout that preserves timestamps.
 */
function readSource(file: string, previous?: CacheEntry): Pick<CacheEntry, 'text' | 'version'> {
  if (previous?.version && fileVersion(statSync(file, { bigint: true })) === previous.version)
    return previous;
  const fd = openSync(file, 'r');
  try {
    const stats = fstatSync(fd, { bigint: true });
    // Two quick writes can share even ctime. Re-read recent files on the next
    // refresh before trusting their metadata (https://git-scm.com/docs/racy-git).
    const cutoff = performance.timeOrigin + performance.now() - 2_000;
    const recent = Number(stats.ctimeMs) >= cutoff;
    const text = readFileSync(fd, 'utf8');
    if (recent && previous?.text === text) return previous;
    return { version: recent ? undefined : fileVersion(stats), text };
  } finally {
    closeSync(fd);
  }
}

function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function cacheEntry(
  root: string,
  file: string,
  sourceFiles: ReadonlySet<string>,
  sameFiles: boolean,
  previous?: CacheEntry,
): CacheEntry {
  const saved = readSource(path.join(root, file), previous);
  if (previous && saved === previous) {
    if (sameFiles && !previous.dependsOnDisk) return previous;
    const linked = scanner.linkImports(root, file, previous, sourceFiles);
    if (linked.sites.every((s, i) => s.target === previous.sites[i].target)) return previous;
    return { ...previous, ...linked };
  }
  let parsed;
  try {
    parsed = scanner.parseImportSites(file, saved.text);
  } catch (error) {
    // ESLint reports the syntax error in the file. Warn its importers too.
    if (errorCode(error) !== 'BABEL_PARSER_SYNTAX_ERROR') throw error;
  }
  const linked = scanner.linkImports(
    root,
    file,
    parsed ?? { sites: [], declarationsOnly: false, builtins: [], startupBuiltins: [] },
    sourceFiles,
  );
  return { ...saved, unparsed: !parsed, ...linked };
}

type LintMode = 'batch' | 'editor';

export function diskGraph(root: string, mode: LintMode = 'editor'): DiskGraph {
  const previous = diskGraphs.get(root);
  if (previous && mode === 'batch') return previous;
  const names = scanner.listSourceFiles(root);
  const sameFiles =
    previous?.sourceFiles.size === names.length && names.every((f) => previous.sourceFiles.has(f));
  const sourceFiles = new Set(names);
  const byFile = new Map(
    scanner.walkImports(sourceFiles, (file) =>
      cacheEntry(root, file, sourceFiles, sameFiles, previous?.byFile.get(file)),
    ),
  );
  const unchanged =
    sameFiles &&
    byFile.size === previous.byFile.size &&
    [...byFile].every(([file, entry]) => entry === previous.byFile.get(file));
  const graph: DiskGraph = {
    root,
    byFile,
    sourceFiles,
    analysis: unchanged ? previous.analysis : undefined,
  };
  diskGraphs.set(root, graph);
  return graph;
}

export function analyse(
  root: string,
  sources: ReadonlySet<string>,
  files: ReadonlyMap<string, FileImports>,
) {
  const edges = [...files.values()].flatMap((entry) => entry.edges);
  const layers = scanner.analyzeLayers(edges, scanner.LOWER_LAYER, scanner.UPPER_LAYERS);
  const { cycles, error: cycleError } = scanner.searchInitializationCycles(edges);
  const plan = planCycleFixes(cycles, files, root, sources);
  // A batch can lint a barrel first. Only these importers need a parser check.
  const candidates = new Set<string>();
  for (const { source, target, edits } of plan.cycles.values()) {
    if (edits && source !== target) candidates.add(path.join(root, source));
  }
  return {
    ...layers,
    cycleError,
    ...plan,
    fixableImporters: [...candidates],
  };
}

interface Finding {
  site: ImportSite;
  messageId: 'layer' | 'unresolved' | 'unparsed' | 'cycle' | 'incomplete';
  data: Record<string, string>;
  edits?: Edit[];
  /** Another file owns the automatic edit. All sites still report on ordinary lint passes. */
  fixedBy?: string;
}

interface ImportGraph {
  layer: Finding[];
  cycles: Finding[];
  cycleError?: Error;
  fixableImporters: string[];
}

/** Helpers outside src/ have no lint pass of their own. Attribute problems in
 * the helper chain to the TypeScript site that imports it. */
function helperSites(graph: DiskGraph, own: FileImports, onlyKind?: ImportKind) {
  const sites = new Map<string, FileImports['sites']>();
  const read = (name: string) => graph.byFile.get(name);
  for (const site of own.sites) {
    if (!site.target?.endsWith('.cjs') || (onlyKind && site.kind !== onlyKind)) continue;
    for (const [file] of scanner.walkImports([site.target], read, onlyKind)) {
      const importers = sites.get(file) ?? [];
      importers.push(site);
      sites.set(file, importers);
    }
  }
  return sites;
}

/** A missing target or an unparseable file can hide both layer violations and cycles. */
function uncheckedImports(
  graph: DiskGraph,
  file: string,
  own: FileImports,
  helpers: ReadonlyMap<string, ImportSite[]>,
) {
  const layer: Finding[] = [];
  const cycles: Finding[] = [];
  let staticHelpers: typeof helpers | undefined;
  function check(site: ImportSite, load: FileImports['sites'][number], helper?: string) {
    const { target } = load;
    let detail: string;
    if (!target) {
      const specifier = helper ? `${helper}: ${load.specifier}` : load.specifier;
      layer.push({ site, messageId: 'unresolved', data: { specifier } });
      detail = `Cannot resolve ${specifier} to check for cycles.`;
    } else if (target !== file && graph.byFile.get(target)?.unparsed) {
      layer.push({ site, messageId: 'unparsed', data: { file: target } });
      detail = `Cannot parse ${target} to check for cycles.`;
    } else return;
    if (site.kind !== 'static' || load.kind !== 'static') return;
    if (helper) {
      // A deferred path may reach the same helper before a fully static path.
      staticHelpers ??= helperSites(graph, own, 'static');
      if (!staticHelpers.get(helper)?.includes(site)) return;
    }
    cycles.push({ site, messageId: 'incomplete', data: { detail } });
  }
  for (const site of own.sites) check(site, site);
  for (const [helper, sites] of helpers) {
    for (const load of graph.byFile.get(helper)?.sites ?? []) {
      for (const site of sites) check(site, load, helper);
    }
  }
  return { layer, cycles };
}

/** Do not rely on an edit in another file if that file can suppress the rule. */
function fixingImporter(graph: DiskGraph, file: string, { source, edits }: Cut) {
  if (!edits || source === file) return;
  const importer = graph.byFile.get(source);
  if (importer && !/\/[*/]\s*eslint(?:-disable|\s)/.test(importer.text))
    return path.join(graph.root, source);
}

/** Match each finding to its original sites, including repeated imports of the same target. */
function findings(
  graph: DiskGraph,
  file: string,
  own: FileImports,
  analysis: Analysis,
): ImportGraph {
  const helpers = helperSites(graph, own);
  const { layer, cycles } = uncheckedImports(graph, file, own, helpers);
  const matching = (target: string, kind?: ImportKind) =>
    own.sites.filter((site) => site.target === target && (!kind || site.kind === kind));
  function cycleSites(files: string[]) {
    const index = files.indexOf(file);
    if (index !== -1) return matching(files[index + 1], 'static');
    // Only a cycle entirely outside src/ lacks a linted participant.
    if (files.every((name) => helpers.has(name))) return helpers.get(files[0]);
  }
  function reportLayer(target: string, edge: SourceImport, kind?: ImportKind) {
    for (const site of matching(target, kind)) {
      layer.push({ site, messageId: 'layer', data: { edge: scanner.describeEdge(edge) } });
    }
  }
  for (const edge of analysis.violations) {
    if (edge.source === file) reportLayer(edge.target, edge, edge.kind);
  }
  for (const [start, edge] of analysis.hopsToViolations(file, analysis.violations)) {
    reportLayer(start, edge);
  }
  for (const [files, cut] of analysis.cycles) {
    const sites = cycleSites(files);
    if (!sites?.length) continue;
    const data = { cycle: scanner.describeCycle(files), cut: `${cut.source} -> ${cut.target}` };
    const fixedBy = fixingImporter(graph, file, cut);
    for (const site of sites) {
      const edits = cut.source === file && cut.target === site.target ? cut.edits : undefined;
      cycles.push({ site, messageId: 'cycle', data, edits, fixedBy });
    }
  }
  return {
    layer,
    cycles,
    cycleError: analysis.cycleError,
    fixableImporters: analysis.fixableImporters,
  };
}

/** Preview edits together. A new file can redirect any saved import, including a package main. */
export function overlay(root: string, graph: DiskGraph, changes: ReadonlyMap<string, string>) {
  const files = new Set([...graph.sourceFiles, ...changes.keys()]);
  const sameFiles = files.size === graph.sourceFiles.size;
  if (!sameFiles) {
    for (const name of files) if (scanner.isShadowedDeclaration(name, files)) files.delete(name);
  }
  const live = new Map(
    scanner.walkImports<CacheEntry>(files, (file) => {
      const text = changes.get(file);
      if (text !== undefined) {
        const parsed = scanner.parseImportSites(file, text);
        return { text, unparsed: false, ...scanner.linkImports(root, file, parsed, files) };
      }
      const saved = graph.byFile.get(file);
      if (!saved) return cacheEntry(root, file, files, false);
      if (sameFiles || saved.unparsed) return saved;
      return { ...saved, ...scanner.linkImports(root, file, saved, files) };
    }),
  );
  return { live, analysis: analyse(root, files, live) };
}

function liveImports(root: string, file: string, text: string, graph: DiskGraph) {
  const cached = graph.byFile.get(file);
  if (cached?.text === text) {
    if (cached.unparsed) return parseFailure(file);
    graph.analysis ??= analyse(root, graph.sourceFiles, graph.byFile);
    return findings(graph, file, cached, graph.analysis);
  }
  const { live, analysis } = overlay(root, graph, new Map([[file, text]]));
  const own = live.get(file);
  if (!own) throw new Error(`Missing imports for ${file}`);
  return findings({ ...graph, byFile: live }, file, own, analysis);
}

const parseFailure = (file: string) =>
  new Error(`The import scanner could not parse ${file}. Check its syntax.`);

export function importGraphFor(
  filename: string,
  source: { readonly text: string },
  rootPath = SOURCE_ROOT,
  mode?: LintMode,
): ImportGraph | Error | undefined {
  const root = realPath(rootPath);
  const file = path.relative(root, realPath(filename)).split(path.sep).join('/');
  if (file.startsWith('../') || path.isAbsolute(file) || !scanner.SOURCE_FILE.test(file)) {
    return undefined;
  }
  // An editor can rename or delete a file between directory listing and open.
  // Retry with a fresh list once, never with a partially refreshed graph.
  for (let attempt = 0; ; attempt++) {
    try {
      const graph = diskGraph(root, mode);
      if (scanner.isShadowedDeclaration(file, graph.sourceFiles)) return undefined;
      return liveImports(root, file, source.text, graph);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'BABEL_PARSER_SYNTAX_ERROR') return parseFailure(file);
      if (!['ENOENT', 'ENOTDIR', 'EISDIR'].includes(code ?? '')) throw error;
      if (attempt) return new Error('Source files changed during import analysis. Retry linting.');
    }
  }
}
