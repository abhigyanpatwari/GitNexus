import fs from 'node:fs/promises';
import path from 'node:path';
import { createScanIgnorePredicate } from '../../../config/ignore-service.js';
import type { WorkspaceFormat } from '../../ingestion/language-provider.js';
import { outsideRepository } from './fs-utils.js';

export async function findWorkspaceSources(repoPath: string, format: WorkspaceFormat) {
  const { getProviderForFile } = await import('../../ingestion/languages/index.js');
  return findWorkspaceFiles(
    repoPath,
    (name) => getProviderForFile(name)?.workspaceFormat?.(name) === format,
  );
}

async function regularTarget(
  repoPath: string,
  child: string,
  ignored: (name: string, directory?: boolean) => boolean,
): Promise<boolean> {
  try {
    const canonical = await fs.realpath(path.join(repoPath, child));
    const relative = path.relative(await fs.realpath(repoPath), canonical);
    if (outsideRepository(relative)) return false;
    // The walker prunes some directories based on their contents (e.g. pyvenv.cfg).
    // Apply the same checks to each directory traversed by a file link.
    const parts = relative.split(path.sep);
    let prefix = '';
    for (const [i, part] of parts.entries()) {
      prefix = prefix ? `${prefix}/${part}` : part;
      if (ignored(prefix, i < parts.length - 1)) return false;
    }
    return (await fs.stat(canonical)).isFile();
  } catch {
    return false;
  }
}

/** Walk only regular source files, respecting the same ignore rules for all workspaces. */
export async function findWorkspaceFiles(
  repoPath: string,
  accepts: (name: string) => boolean,
): Promise<string[]> {
  const results: string[] = [];
  const ignored = await createScanIgnorePredicate(repoPath);

  async function walk(dir: string, rel: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const directory = entry.isDirectory();
      if (!directory && !accepts(entry.name)) continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (ignored(child, directory)) continue;
      if (directory) await walk(path.join(dir, entry.name), child);
      else if (
        entry.isFile() ||
        (entry.isSymbolicLink() && (await regularTarget(repoPath, child, ignored)))
      )
        results.push(child);
    }
  }

  await walk(repoPath, '');
  return results;
}
