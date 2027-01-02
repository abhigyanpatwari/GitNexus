import fs from 'node:fs/promises';
import { createReadStream, type Dirent } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { inSeries, mapConcurrent } from '../../../../lib/utils.js';
import { logger } from '../../../logger.js';
import { isDev } from '../../utils/env.js';
import { repoPath } from './constructor-projects.js';
import { createCsharpStructureScanner } from './namespace-siblings.js';

/** C# project config parsed from .csproj files */
export interface CSharpProjectConfig {
  /** Root namespace from <RootNamespace> or assembly name (default: project directory name) */
  rootNamespace: string;
  /** Directory containing the .csproj file */
  projectDir: string;
}

/**
 * Declared-namespace evidence used to gate C# suffix-fallback resolution so
 * BCL usings (e.g. `System.Threading.Tasks`) can't match a coincidentally-
 * named local file (#1881).
 */
export interface CSharpNamespaceEvidence {
  /** Every `namespace X.Y` declared in-repo (scan may be capped — see `truncated`). */
  readonly declaredNamespaces?: ReadonlySet<string>;
  /** csproj RootNamespace values plus the top-level segment of each declared
   *  namespace — the anchor set for the parent-namespace gate direction. */
  readonly rootNamespaces?: ReadonlySet<string>;
  /** True when scan limits, unreadable inputs or a partially parsed namespace
   *  may leave the namespace set incomplete. Unmatched usings can then fall
   *  back to suffix lookup except under known external roots such as System. */
  readonly truncated?: boolean;
}

/** A source with a lexical global directive must contribute a parsed import. Preprocessor
 * branches can change both globals and the namespace to which a relative using binds. */
export type SourceUsingEvidence = 'empty' | 'ordinary' | 'global' | 'unknown';

/** One repository traversal collects project configs, declared namespaces and compiler-source evidence. */
export interface CSharpProjectScan {
  readonly configs: CSharpProjectConfig[];
  readonly sources?: ReadonlyMap<string, SourceUsingEvidence>;
  readonly declaredNamespaces: ReadonlySet<string>;
  readonly rootNamespaces: ReadonlySet<string>;
  readonly truncated: boolean;
  /** Files or directories that could hide compiler inputs from constructor lookup. */
  readonly projectScanTruncated: boolean;
  /** Project files the root-namespace scan omitted because they were unreadable or over the cap. */
  readonly omittedProjects: readonly string[];
}

/** Project a workspace scan into the namespace evidence used by import resolution. */
export function csharpScanToEvidence(scan: CSharpProjectScan): CSharpNamespaceEvidence {
  return {
    declaredNamespaces: scan.declaredNamespaces,
    rootNamespaces: scan.rootNamespaces,
    truncated: scan.truncated,
  };
}

// BFS bounds shared by the C# project/namespace scan. Sized to comfortably
// exceed normal C# repos so `truncated` stays the rare exception it was meant
// to be: a too-low cap trips `truncated=true` on ordinary repos, which makes
// `csharpSuffixFallbackAllowed` fail OPEN for every import and silently
// disables the #1881 gate. Truncation remains the safety valve for genuinely
// pathological trees (deep generated output, huge monorepos).
const CSHARP_SCAN_MAX_DEPTH = 24;
const CSHARP_SCAN_MAX_DIRS = 20000;
// Bound on in-flight file reads per directory so a directory with thousands of
// `.cs` files can't exhaust file descriptors / spike memory. Mirrors the
// Phase-1 walker's `READ_CONCURRENCY` (see `filesystem-walker.ts`).
const CSHARP_SCAN_READ_CONCURRENCY = 32;
const CSHARP_SCAN_SKIP_DIRS = new Set(['node_modules', '.git', 'bin', 'obj']);
/** Exported so a unit test can pin it against the previous backtracking-prone form. */
export const CSHARP_ROOT_NAMESPACE_RE = /<RootNamespace>([^<]+)<\/RootNamespace>/;

/**
 * Single BFS over a repo that collects BOTH .csproj configs and the set of
 * `namespace` declarations from `.cs` files.
 *
 * The csproj walk is cheap (a handful of project files); the namespace scan
 * is NOT — it opens and reads every `.cs` file in the repo to collect its
 * `namespace` declarations. That `.cs` read cost is the price of the #1881
 * gate, not a saving: collapsing the csproj and namespace walks into one BFS
 * avoids a second directory traversal, but the per-file `.cs` reads are new
 * work this scan introduces. Reads within a directory are issued in bounded
 * windows (see below); directories are still visited breadth-first.
 */
export async function scanCSharpProject(repoRoot: string): Promise<CSharpProjectScan> {
  const configs: CSharpProjectConfig[] = [];
  const omittedProjects: string[] = [];
  const sources = new Map<string, SourceUsingEvidence>();
  const declaredNamespaces = new Set<string>();
  const rootNamespaces = new Set<string>();
  const queue = [{ dir: repoRoot, depth: 0 }];
  let projectScanTruncated = false;
  let namespaceScanIncomplete = false;
  let incompleteNamespaces = false;
  let unknownSources = false;
  // Directories are visited breadth-first and strictly in order: `configs` and the shared
  // namespace sets fill in visit order, and each visit appends to `queue`. The generator is
  // read lazily, so the queue growth is seen; at the cap it stops the walk.
  function* pending() {
    for (let i = 0; i < queue.length; i++) {
      if (i >= CSHARP_SCAN_MAX_DIRS) {
        projectScanTruncated = true;
        namespaceScanIncomplete = true;
        return;
      }
      yield queue[i];
    }
  }
  await inSeries(pending(), async ({ dir, depth }) => {
    const listing = await scanDirectory(dir, depth, queue);
    const results = await mapConcurrent(
      listing.projects,
      (name) => readCsprojConfig(path.join(dir, name), name, repoRoot, dir),
      { concurrency: CSHARP_SCAN_READ_CONCURRENCY },
    );
    results.forEach((result, index) => {
      if (result.rootNamespace) rootNamespaces.add(result.rootNamespace);
      if (result.config) {
        configs.push(result.config);
        return;
      }
      omittedProjects.push(repoPath(repoRoot, path.join(dir, listing.projects[index]!)));
    });
    const reads = await mapConcurrent(
      listing.sources,
      (file) => collectDeclaredNamespaces(file, declaredNamespaces, rootNamespaces),
      { concurrency: CSHARP_SCAN_READ_CONCURRENCY },
    );
    listing.sources.forEach((file, i) => {
      const evidence = reads[i];
      sources.set(
        repoPath(repoRoot, file),
        evidence && evidence !== 'partial-namespace' ? evidence : 'unknown',
      );
    });
    const missingConfig = results.some((value) => !value.config);
    unknownSources ||= listing.unknownSources || missingConfig;
    namespaceScanIncomplete ||= listing.incomplete || reads.includes(undefined);
    projectScanTruncated ||= listing.incomplete || missingConfig || reads.includes(undefined);
    incompleteNamespaces ||= reads.includes('partial-namespace');
  });
  // An omitted .csproj leaves constructor lookup without that project's inputs, but the
  // `.cs` namespace scan can still be complete. Using resolution must not fail the #1881
  // gate open solely because a project file could not be read.
  const truncated = namespaceScanIncomplete || incompleteNamespaces;
  if (truncated) {
    const causes = [];
    if (namespaceScanIncomplete)
      causes.push(
        `directory or depth limit (${CSHARP_SCAN_MAX_DIRS} directories, ${CSHARP_SCAN_MAX_DEPTH} levels) or an unreadable or skipped input`,
      );
    if (incompleteNamespaces) causes.push('a namespace declaration could not be fully parsed');
    logger.warn(
      `[csharp] namespace scan of ${repoRoot} truncated (${causes.join(', ')}). The #1881 suffix fallback may allow unmatched usings. Known external roots remain gated.`,
    );
  } else if (omittedProjects.length > 0) {
    logger.warn(
      `[csharp] omitted ${omittedProjects.length} unreadable or oversized project file${
        omittedProjects.length === 1 ? '' : 's'
      } under ${repoRoot}. Constructor lookup will not pool those compilations.`,
    );
  }
  return {
    configs,
    sources: unknownSources || (await hasEnclosingProject(repoRoot)) ? undefined : sources,
    declaredNamespaces,
    rootNamespaces,
    truncated,
    projectScanTruncated,
    omittedProjects,
  };
}

/** A project above the indexed root may compile these files together with unseen global usings. */
async function hasEnclosingProject(root: string): Promise<boolean> {
  let dir = path.resolve(root);
  while (dir !== path.dirname(dir)) {
    dir = path.dirname(dir);
    const entries = await fs.readdir(dir).catch(() => undefined);
    if (entries?.some((name) => name.toLowerCase().endsWith('.csproj')) ?? true) return true;
  }
  return false;
}

async function scanDirectory(dir: string, depth: number, queue: { dir: string; depth: number }[]) {
  const sources: string[] = [];
  const projects: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => undefined);
  if (!entries) return { sources, projects, incomplete: true, unknownSources: true };
  const directories = entries.filter(
    (entry) => entry.isDirectory() && !CSHARP_SCAN_SKIP_DIRS.has(entry.name),
  );
  const incomplete = directories.length > 0 && depth >= CSHARP_SCAN_MAX_DEPTH;
  if (!incomplete) {
    for (const entry of directories)
      queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
  }
  const files = entries.filter((entry) => entry.isFile());
  for (const { name } of files) {
    if (name.endsWith('.csproj')) projects.push(name);
    if (name.endsWith('.cs')) sources.push(path.join(dir, name));
  }
  // A case-insensitive file system compiles `Util.CS`, which the scan does not read.
  const mixedCase = files.some(
    ({ name }) => /\.(?:cs|csproj)$/i.test(name) && !/\.(?:cs|csproj)$/.test(name),
  );
  const unknownSources = mixedCase || entries.some((entry) => entry.isSymbolicLink());
  const skippedSources = await skippedLinks(dir, entries);
  return {
    sources,
    projects,
    incomplete: incomplete || skippedSources || mixedCase,
    unknownSources,
  };
}

/** A linked source or project, directory or dangling target can hide compilation inputs. */
async function skippedLinks(dir: string, entries: readonly Dirent[]): Promise<boolean> {
  const links = entries.filter(
    (entry) => entry.isSymbolicLink() && !CSHARP_SCAN_SKIP_DIRS.has(entry.name),
  );
  const skipped = await mapConcurrent(
    links,
    async ({ name }) => {
      if (/\.(?:cs|csproj)$/i.test(name)) return true;
      // A linked directory can supply SDK compile items through its descendants.
      const target = await fs.stat(path.join(dir, name)).catch(() => undefined);
      return target?.isDirectory() ?? true;
    },
    { concurrency: CSHARP_SCAN_READ_CONCURRENCY },
  );
  return skipped.some(Boolean);
}

// Generous soft budget for locating `<RootNamespace>`: a real .csproj declares
// it in the first PropertyGroup near the top, so this is only reached by a
// pathological project file with a huge leading ItemGroup and no early
// RootNamespace. On hit we OMIT the config rather than guess a root (Codex F4).
const CSPROJ_ROOT_SCAN_MAX_BYTES = 4 * 1024 * 1024;
// Overlap kept across stream chunks so a `<RootNamespace>` tag straddling a
// chunk boundary is still matched (the tag + a short namespace value fit well
// within this window).
const CSPROJ_TAG_OVERLAP = 512;

/** Length of the longest proper prefix of `marker` that ends `text`, searching only from `start`. */
function partialMarkerLength(text: string, start: number, marker: string): number {
  let length = Math.min(marker.length - 1, text.length - start);
  while (length && !text.endsWith(marker.slice(0, length))) length--;
  return length;
}

/** Remove XML comments across stream chunks, retaining only an unfinished delimiter. */
function projectMarkup() {
  let inside = false;
  let pending = '';
  return (chunk: string) => {
    const text = pending + chunk;
    let visible = '';
    let start = 0;
    for (;;) {
      const marker = inside ? '-->' : '<!--';
      const at = text.indexOf(marker, start);
      if (at < 0) {
        const end = text.length - partialMarkerLength(text, start, marker);
        pending = text.slice(end);
        return inside ? visible : visible + text.slice(start, end);
      }
      if (!inside) visible += text.slice(start, at);
      inside = !inside;
      start = at + marker.length;
    }
  };
}

/**
 * Stream a `.csproj` just far enough to find `<RootNamespace>`, in constant
 * memory and without a stat-then-read filesystem race. Returns the namespace
 * when found; otherwise `rootNamespace: null` with `capHit` distinguishing a
 * genuine read-to-EOF absence (`false`) from "not found within the soft budget"
 * (`true`) — so the caller never synthesizes a wrong filename root for a late
 * tag (Codex F4).
 */
async function findCsprojRootNamespace(
  csprojPath: string,
): Promise<{ rootNamespace: string | null; capHit: boolean }> {
  const stream = createReadStream(csprojPath, { encoding: 'utf-8' });
  const markup = projectMarkup();
  let window = '';
  let bytesRead = 0;
  try {
    for await (const chunk of stream) {
      const text = chunk as string;
      bytesRead += text.length;
      window = window.slice(-CSPROJ_TAG_OVERLAP) + markup(text);
      const rootNamespace = CSHARP_ROOT_NAMESPACE_RE.exec(window)?.[1];
      if (rootNamespace !== undefined) {
        stream.destroy();
        return { rootNamespace: rootNamespace.trim(), capHit: false };
      }
      // Constructor lookup still refuses manifests over the 4 MB cap. RootNamespace
      // stays a streaming scan so a late tag on a large project still anchors usings.
    }
  } catch {
    // Unreadable .csproj: don't guess a filename root either — omit the config.
    return { rootNamespace: null, capHit: true };
  }
  return { rootNamespace: null, capHit: false }; // read to EOF, tag genuinely absent
}

async function readCsprojConfig(
  csprojPath: string,
  fileName: string,
  repoRoot: string,
  dir: string,
): Promise<{ config: CSharpProjectConfig | null; rootNamespace?: string }> {
  const { rootNamespace: found, capHit } = await findCsprojRootNamespace(csprojPath);
  // A late `<RootNamespace>` we couldn't reach (capHit) or an unreadable file
  // must NOT synthesize a filename root — a wrong authoritative root would make
  // imports under the real root resolve to nothing and suppress the fallback
  // (Codex F4). Omit the config so the no-csproj fallback stays available. Only
  // fall back to the filename on a genuine read-to-EOF absence of the tag.
  if (capHit) return { config: null };
  const oversized = (await fs.stat(csprojPath).catch(() => undefined))?.size ?? 0;
  const rootNamespace = found ?? fileName.replace(/\.csproj$/, '');
  if (oversized > CSPROJ_ROOT_SCAN_MAX_BYTES) return { config: null, rootNamespace };
  const projectDir = path.relative(repoRoot, dir).replaceAll('\\', '/');
  if (isDev) {
    logger.info(
      `📦 Loaded C# project: ${fileName} (namespace: ${rootNamespace}, dir: ${projectDir})`,
    );
  }
  return { config: { rootNamespace, projectDir }, rootNamespace };
}

/**
 * Stream one `.cs` file line-by-line and collect its declared `namespace` names
 * into the shared Sets.
 *
 * Streaming (rather than reading the whole file into a string) keeps memory
 * constant regardless of file size, so a large generated `.cs` (`*.g.cs`, EF /
 * gRPC output) is fully scanned instead of skipped by a per-file size cap —
 * which would otherwise trip `truncated` and disable the #1881 gate repo-wide.
 * Only the cheap line scan streams here; the tree-sitter PARSE path keeps its
 * own size cap.
 *
 * A missing result leaves namespace evidence incomplete. Conditional sources or global directives
 * that the parser does not reproduce leave visibility unknown for their compiling projects.
 */
async function collectDeclaredNamespaces(
  filePath: string,
  declaredNamespaces: Set<string>,
  rootNamespaces: Set<string>,
): Promise<SourceUsingEvidence | 'partial-namespace' | undefined> {
  const scanner = createCsharpStructureScanner();
  let conditional = false;
  let hasText = false;
  try {
    // `crlfDelay: Infinity` treats every `\r\n` as a single break; the line
    // scanner is terminator-agnostic, so a streamed scan yields the same
    // namespaces as scanning the whole file content at once.
    const lines = createInterface({
      input: createReadStream(filePath, { encoding: 'utf-8' }),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      hasText ||= line.trim().length > 0;
      scanner.pushLine(line);
      conditional ||= /^\s*#\s*(?:if|elif)\b/u.test(line);
    }
  } catch {
    return undefined;
  }
  if (!hasText) return 'empty';
  const structure = scanner.result();
  for (const ns of structure.namespaces) {
    declaredNamespaces.add(ns);
    const dot = ns.indexOf('.');
    rootNamespaces.add(dot === -1 ? ns : ns.slice(0, dot));
  }
  // A declaration can share a line with a using. It limits this line scanner's namespace
  // evidence, while the parser still sees the whole file and its compiler project.
  if (structure.incomplete && !structure.onlyGlobalUsingsIncomplete)
    return conditional ? undefined : 'partial-namespace';
  if (conditional || structure.onlyGlobalUsingsIncomplete) return 'unknown';
  if (
    structure.hasGlobalAlias ||
    structure.globalUsingNamespaces?.length ||
    structure.globalUsingStaticPaths?.length
  )
    return 'global';
  return 'ordinary';
}
