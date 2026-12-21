import path from 'node:path';
import { HISTORY_FILE, runHistoryJob } from '../../core/history/commit-history.js';
import { compareCodeUnits } from '../../lib/utils.js';
import { mapPool } from '../../storage/map-pool.js';
import {
  canonicalizePath,
  getStoragePaths,
  loadMeta,
  resolveBranchPlacement,
} from '../../storage/repo-manager.js';
import type { LocalBackend } from './local-backend.js';
import { parseQueryRepositories } from './multi-repo-query.js';

type Repo = Awaited<ReturnType<LocalBackend['selectToolRepository']>>;

async function searchOne(repo: Repo, branch: string | undefined, text: string, limit: number) {
  const source = { repo: repo.name, _repo: repo.repoPath };
  try {
    const pin = branch
      ? (await resolveBranchPlacement(repo.repoPath, branch, repo.storagePath)).branch
      : undefined;
    const dir = path.dirname(getStoragePaths(repo.repoPath, pin, repo.storagePath).metaPath);
    const { hits, tip, shallow } = await runHistoryJob({
      kind: 'search',
      file: path.join(dir, HISTORY_FILE),
      text,
      limit,
    });
    const meta = await loadMeta(dir);
    if (!meta || meta.lastCommit !== tip || (branch && meta.branch !== branch)) {
      return {
        ...source,
        hits: [],
        error: 'History is out of date. Run gitnexus analyze --index-commits.',
      };
    }
    return { ...source, hits, tip, shallow };
  } catch {
    return {
      ...source,
      hits: [],
      error: 'History unavailable. Run gitnexus analyze --index-commits.',
    };
  }
}

export async function searchCommits(
  backend: Pick<LocalBackend, 'selectToolRepository'>,
  params: Record<string, unknown>,
) {
  const { repo, search_query, limit = 10 } = params;
  const branch = typeof params.branch === 'string' ? params.branch : undefined;
  if (
    typeof search_query !== 'string' ||
    search_query.length > 512 ||
    !/[\p{L}\p{N}]/u.test(search_query) ||
    search_query.includes('\0')
  ) {
    return { error: 'search_query must contain words or a hash (maximum 512 characters).' };
  }
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50)
    return { error: 'limit must be an integer from 1 to 50.' };
  if (params.branch !== undefined && branch === undefined)
    return { error: 'Expected a branch name.' };
  let names: string[] | undefined;
  try {
    if (repo !== undefined) names = parseQueryRepositories(Array.isArray(repo) ? repo : [repo]);
  } catch {
    return {
      error: 'Expected a repository name or path, or a list of 1–10 repositories without groups.',
    };
  }

  // Resolve the complete selection before opening any database, including aliases.
  const selected = new Map<string, Repo>();
  for (const name of names ?? [undefined]) {
    const handle = await backend.selectToolRepository(name, branch, {
      allowCwdDefault: true,
    });
    const repoPath = canonicalizePath(handle.repoPath);
    selected.set(process.platform === 'win32' ? repoPath.toLowerCase() : repoPath, {
      ...handle,
      repoPath,
    });
  }
  const members = await mapPool(
    [...selected.values()],
    (repo) => searchOne(repo, branch, search_query.trim(), limit),
    4,
  );
  // BM25 scores are local to a corpus. Interleave by local rank like multi-repo query.
  const results = members
    .flatMap(({ hits, repo, _repo }) =>
      hits.map((hit, index) => ({
        ...hit,
        repo,
        _repo,
        rank: index + 1,
      })),
    )
    .sort((a, b) => a.rank - b.rank || compareCodeUnits(a._repo, b._repo))
    .slice(0, limit);
  const per_repo = members.map(({ hits, ...info }) => ({ ...info, candidates: hits.length }));
  const partial = members.some((m) => 'error' in m || m.shallow);
  return {
    results,
    per_repo,
    partial,
    ...(members.every((m) => 'error' in m)
      ? {
          error:
            'No selected repository has a current commit index. Run gitnexus analyze --index-commits.',
        }
      : {}),
  };
}
