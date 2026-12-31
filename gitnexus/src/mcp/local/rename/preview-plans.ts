import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  getLanguageFromFilename,
  RenameFailure,
  type GraphNode,
  type RenamePlan,
  type RenameSymbol,
} from 'gitnexus-shared';
import {
  READ_CONCURRENCY,
  walkRepositoryPaths,
} from '../../../core/ingestion/filesystem-walker.js';
import { readFileHead } from '../../../core/ingestion/utils/shebang.js';
import { mapConcurrent } from '../../../lib/utils.js';
import { validateRenameResolution, type RenameResolutionVersion } from './resolution-version.js';

const UNREADABLE_CHANGED =
  ', and it changed since the last analyze, so rename coverage is incomplete. Make it readable, re-analyze, then preview again.';
const UNREADABLE_SCRIPT_RISK =
  ', which may be a script that refers to this symbol, so rename coverage is incomplete. Make it readable, or exclude it in .gitnexusignore and re-analyze, then preview again.';

const readErrorSuffix = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code ? ` (${code})` : '';
};

function unreadableChangedSinceAnalyze(filePath: string, error: unknown): never {
  throw new RenameFailure(
    'incomplete_semantics',
    `Cannot read ${filePath}${readErrorSuffix(error)}${UNREADABLE_CHANGED}`,
  );
}

function unreadableScriptRisk(filePath: string, error: unknown): never {
  throw new RenameFailure(
    'incomplete_semantics',
    `Cannot read ${filePath}${readErrorSuffix(error)}${UNREADABLE_SCRIPT_RISK}`,
  );
}

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_PLANS = 16;
const LIFETIME_MS = 15 * 60 * 1000;

interface Preview {
  root: string;
  plan: RetainedRenamePlan;
  graph: string;
  sources: string[];
  versions: Map<string, RenameSourceVersion>;
  expires: number;
  bytes: number;
}

export interface RenameSourceVersion {
  real: string;
  hash: string;
}
export interface RetainedRenamePlan extends RenamePlan {
  /** Evidence-only sources retain hashes and targets rather than full source text. */
  evidence: ReadonlyMap<string, RenameSourceVersion>;
  /** Approved edited targets survive validation and are never re-established by apply. */
  targets: ReadonlyMap<string, string>;
  resolution?: RenameResolutionVersion;
}

function symbolIdentity(symbol: RenameSymbol): string {
  return JSON.stringify([
    symbol.uid,
    symbol.name,
    symbol.kind,
    symbol.filePath,
    symbol.startLine,
    symbol.endLine,
  ]);
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Hash every byte with bounded memory, including sources above the index size limit. */
export async function readRenameSourceVersion(file: string): Promise<RenameSourceVersion> {
  const real = await fs.realpath(file);
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file, { highWaterMark: 64 * 1024 }))
    digest.update(chunk);
  return { real, hash: digest.digest('hex') };
}

/**
 * Throws unless the file is a regular file whose change time predates
 * `contentReadAfter`, the moment analyze began reading file contents: then its
 * bytes are the ones the index stored. Unlike the mtime (touch -d, touch -r,
 * cp -p), the change time cannot be set back, and a chmod moves it too. A file
 * that cannot be stat'ed, or a missing analyze time, proves nothing. Returns
 * the stat, whose size then is the size analyze saw.
 */
async function assertUnchangedSinceRead(
  absolutePath: string,
  filePath: string,
  contentReadAfter: number | undefined,
  error: unknown,
): Promise<Stats> {
  // Retargeting a symlink changes the link's own change time, not the target's.
  const [stat, link] = await Promise.all([
    fs.stat(absolutePath).catch(() => undefined),
    fs.lstat(absolutePath).catch(() => undefined),
  ]);
  if (!stat?.isFile() || !link) unreadableScriptRisk(filePath, error);
  if (
    typeof contentReadAfter !== 'number' ||
    !Number.isFinite(contentReadAfter) ||
    Math.max(stat.ctimeMs, link.ctimeMs) >= contentReadAfter
  ) {
    unreadableChangedSinceAnalyze(filePath, error);
  }
  return stat;
}

/**
 * The first bytes of an extensionless file (#2707). A file that cannot be checked
 * or read might be a script referring to the symbol, so it fails, unless it is
 * unchanged since analyze read it and it is empty or the index stored it as plain
 * data or a binary: then it reads as '' and stays out of scope.
 */
export async function extensionlessHead(
  absolutePath: string,
  filePath: string,
  indexedHead: unknown,
  indexedAtMs?: number,
): Promise<string> {
  try {
    return await readFileHead(absolutePath);
  } catch (error) {
    const stat = await assertUnchangedSinceRead(absolutePath, filePath, indexedAtMs, error);
    // Nothing to run or refer to. The stored head cannot say so: '' is also what
    // analyze stores for a file it could not read, or under reduced content retention.
    if (stat.size === 0) return '';
    if (typeof indexedHead !== 'string' || indexedHead === '')
      unreadableScriptRisk(filePath, error);
    // The index stores search-normalized text: line breaks fold into spaces, so
    // a script's first line runs into its body. Any stored `#!` may be a script.
    const { getLanguageForFileContent } =
      await import('../../../core/ingestion/languages/index.js');
    if (indexedHead.startsWith('#!') || getLanguageForFileContent(filePath, indexedHead) !== null) {
      unreadableScriptRisk(filePath, error);
    }
    return '';
  }
}

/**
 * Include untracked and oversized sources; a size filter must not hide new targets.
 * `nodes` supplies the indexed text of files that cannot be read.
 */
export async function renameSourceInventory(
  root: string,
  nodes: readonly GraphNode[] = [],
): Promise<string[]> {
  // Provider modules belong to rename execution, never MCP server startup.
  const { getLanguageForFileContent, getProviderForFile, needsContentLanguageClassification } =
    await import('../../../core/ingestion/languages/index.js');
  let sources: string[] = [];
  await walkRepositoryPaths(root, undefined, {
    quiet: true,
    onPathsDiscovered: async (files) => {
      const byPath = files.filter(
        (file) => getLanguageFromFilename(file) || getProviderForFile(file),
      );
      // Extensionless files are sources only if their first line says so (shebang
      // scripts); a LICENSE or a directory symlink must not join the inventory.
      // Read just the head: this runs before the walker's size cap applies.
      const known = new Set(byPath);
      const candidates = files.filter(
        (file) => !known.has(file) && needsContentLanguageClassification(file),
      );
      // A file that cannot be checked or opened might be a script, so the
      // inventory fails unless its indexed text shows it is not one; vanished
      // and non-regular entries read as ''.
      const indexedByPath = new Map(
        nodes
          .filter((node) => node.label === 'File')
          .map((node) => [node.properties.filePath, node.properties]),
      );
      let readError: unknown;
      const heads = await mapConcurrent(
        candidates,
        (file) => {
          const props = indexedByPath.get(file);
          return extensionlessHead(
            path.join(root, file),
            file,
            props?.indexedHead,
            props?.indexedAtMs,
          );
        },
        {
          concurrency: READ_CONCURRENCY,
          onError: (error) => {
            readError ??= error;
          },
        },
      );
      if (readError !== undefined) throw readError;
      const scripts = candidates.filter(
        (file, i) => getLanguageForFileContent(file, heads[i] ?? '') !== null,
      );
      sources = [...byPath, ...scripts].sort((a, b) => Number(a > b) - Number(a < b));
    },
  });
  return sources;
}

function graphVersion(nodes: readonly GraphNode[], references: readonly string[]): string {
  const digest = createHash('sha256');
  for (const node of [...nodes].sort((a, b) => a.id.localeCompare(b.id))) {
    const p = node.properties;
    digest.update(
      JSON.stringify([node.id, node.label, p.name, p.filePath, p.startLine, p.endLine]),
    );
  }
  digest.update(JSON.stringify([...references].sort()));
  return digest.digest('hex');
}

/** Process-local capabilities: no caller-provided edit payload is ever trusted. */
export class RenamePreviewPlans {
  private readonly plans = new Map<string, Preview>();
  private bytes = 0;

  private remove(token: string): void {
    const preview = this.plans.get(token);
    if (preview) this.bytes -= preview.bytes;
    this.plans.delete(token);
  }

  async remember(
    root: string,
    plan: RenamePlan,
    nodes: readonly GraphNode[],
    references: readonly string[],
    sources: string[],
    resolution?: RenameResolutionVersion,
  ): Promise<string> {
    const editedPaths = new Set(plan.edits.map((edit) => path.resolve(root, edit.file_path)));
    const unindexedPaths = sources
      .map((file) => path.resolve(root, file))
      .filter((file) => !plan.snapshots.has(file));
    let bytes =
      512 + JSON.stringify([plan.symbol, plan.coverage]).length * 2 + (resolution?.bytes ?? 0);
    for (const [file, source] of plan.snapshots)
      bytes += file.length * 4 + 512 + (editedPaths.has(file) ? source.length * 2 : 0);
    for (const edit of plan.edits) bytes += JSON.stringify(edit).length * 2 + 64;
    for (const source of sources) bytes += source.length * 2 + 32;
    for (const file of unindexedPaths) bytes += file.length * 4 + 512;
    if (bytes > MAX_BYTES)
      throw new RenameFailure(
        'plan_too_large',
        'The preview exceeds the retained-plan memory budget. Narrow the indexed repository before retrying.',
      );
    const immutable: RetainedRenamePlan = {
      ...structuredClone({
        symbol: plan.symbol,
        new_name: plan.new_name,
        coverage: plan.coverage,
        edits: plan.edits,
        snapshots: new Map([...plan.snapshots].filter(([file]) => editedPaths.has(file))),
      }),
      evidence: new Map(),
      targets: new Map(),
      resolution,
    };
    const versions = new Map<string, RenameSourceVersion>();
    const evidence = new Map<string, RenameSourceVersion>();
    for (const [file, source] of plan.snapshots)
      versions.set(file, { real: await fs.realpath(file), hash: hash(source) });
    // An existing unindexed source can gain a reference without changing the
    // inventory paths. Bind its contents and target without replanning its edits.
    for (const file of unindexedPaths) versions.set(file, await readRenameSourceVersion(file));
    const targets = new Map([...editedPaths].map((file) => [file, versions.get(file)!.real]));
    const editedTargets = new Set(targets.values());
    for (const [file, version] of versions) {
      if (editedPaths.has(file)) continue;
      if (editedTargets.has(version.real))
        throw new RenameFailure(
          'duplicate_file',
          `An unedited source aliases a rename destination: ${path.relative(root, file)}`,
        );
      evidence.set(file, version);
    }
    immutable.evidence = evidence;
    immutable.targets = targets;
    const token = randomBytes(32).toString('hex');
    const canonicalRoot = await fs.realpath(root);
    const graph = graphVersion(nodes, references);
    // Evict immediately before insertion, without yielding: concurrent previews
    // must share the same count and retained-memory budget.
    for (const [existing, preview] of this.plans)
      if (preview.expires <= Date.now()) this.remove(existing);
    while (this.plans.size >= MAX_PLANS || this.bytes + bytes > MAX_BYTES)
      this.remove(this.plans.keys().next().value!);
    this.plans.set(token, {
      root: canonicalRoot,
      plan: immutable,
      graph,
      sources: [...sources],
      versions,
      expires: Date.now() + LIFETIME_MS,
      bytes,
    });
    this.bytes += bytes;
    return token;
  }

  async take(
    token: string,
    root: string,
    symbol: RenameSymbol,
    newName: string,
    nodes: readonly GraphNode[],
    references: readonly string[],
  ): Promise<RetainedRenamePlan> {
    const preview = this.plans.get(token);
    if (!preview || preview.expires <= Date.now()) {
      this.remove(token);
      throw new RenameFailure(
        'invalid_plan',
        'The rename preview expired, was consumed or evicted, or belongs to another server. Request and review a fresh preview.',
      );
    }
    // Reserve synchronously: concurrent apply calls must never share a capability.
    this.remove(token);
    if (
      preview.root !== (await fs.realpath(root)) ||
      symbolIdentity(preview.plan.symbol) !== symbolIdentity(symbol) ||
      preview.plan.new_name !== newName
    )
      throw new RenameFailure(
        'plan_mismatch',
        'The repository, target, and new name must match the reviewed preview.',
      );
    if (preview.graph !== graphVersion(nodes, references))
      throw new RenameFailure(
        'stale_graph',
        'The indexed target set changed after preview. Review a fresh preview.',
      );
    if (
      JSON.stringify(preview.sources) !== JSON.stringify(await renameSourceInventory(root, nodes))
    )
      throw new RenameFailure(
        'source_set_changed',
        'The repository source-file set changed after preview, including untracked files. Re-analyze and review a fresh preview.',
      );
    for (const [file, version] of preview.versions) {
      try {
        const current = await readRenameSourceVersion(file);
        if (current.real === version.real && current.hash === version.hash) continue;
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
          throw error;
      }
      throw new RenameFailure(
        'source_changed',
        `Source contents or target changed after preview: ${path.relative(root, file)}. Review a fresh preview.`,
      );
    }
    await validateRenameResolution(preview.plan.resolution);
    return preview.plan;
  }
}
