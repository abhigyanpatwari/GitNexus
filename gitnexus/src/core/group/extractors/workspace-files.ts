import fs from 'node:fs/promises';
import path from 'node:path';
import { loadIgnoreRules, shouldIgnorePath } from '../../../config/ignore-service.js';

export async function findWorkspaceSources(repoPath: string, format: 'gomod' | 'jvm' | 'cargo') {
  const { getProviderForFile } = await import('../../ingestion/languages/index.js');
  return findWorkspaceFiles(
    repoPath,
    (name) => getProviderForFile(name)?.workspaceFormat?.(name) === format,
  );
}

/** Walk only regular source files, respecting the same ignore rules for all workspaces. */
export async function findWorkspaceFiles(
  repoPath: string,
  accepts: (name: string) => boolean,
): Promise<string[]> {
  const results: string[] = [];
  const rules = await loadIgnoreRules(repoPath);

  async function walk(dir: string, rel: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const directory = entry.isDirectory();
      if (!directory && !(entry.isFile() && accepts(entry.name))) continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (shouldIgnorePath(child) || rules?.ignores(directory ? child + '/' : child)) continue;
      if (directory) await walk(path.join(dir, entry.name), child);
      else results.push(child);
    }
  }

  await walk(repoPath, '');
  return results;
}
