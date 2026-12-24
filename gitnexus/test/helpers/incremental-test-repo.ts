import { fixtureGitExecutable } from './git-executable.js';
import { execFileSync } from 'node:child_process';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { getStoragePaths, type RepoMeta } from '../../src/storage/repo-manager.js';

/** Point an incremental analysis at a fresh repo and an isolated registry. */
export async function createIsolatedAnalysisRepo(
  tempDirectory: string,
  stubEnv: (name: string, value: string | undefined) => void,
): Promise<string> {
  const root = await realpath(tempDirectory);
  const repo = path.join(root, 'repo');
  await mkdir(repo);
  stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
  stubEnv('GITNEXUS_STORAGE_PATH', undefined);
  stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
  stubEnv('GITNEXUS_SHARED_STORE', 'off');
  return repo;
}

export function withoutAnalysisFeature(meta: RepoMeta, featureId: string): RepoMeta {
  return {
    ...meta,
    analysisFeatures: Object.fromEntries(
      Object.entries(meta.analysisFeatures ?? {}).filter(([id]) => id !== featureId),
    ),
  };
}

export async function readWildcardServiceAnnotations(repoPath: string): Promise<string[]> {
  const adapter = await import('../../src/core/lbug/lbug-adapter.js');
  const { lbugPath } = getStoragePaths(repoPath);
  await adapter.initLbug(lbugPath);
  try {
    const rows = (await adapter.executeQuery(
      "MATCH (c:Class) WHERE c.name = 'WildcardService' " +
        'RETURN c.frameworkAnnotations AS frameworkAnnotations LIMIT 1',
    )) as Array<{ frameworkAnnotations?: unknown }>;
    const value = rows[0]?.frameworkAnnotations;
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : [];
  } finally {
    await adapter.closeLbug();
  }
}

/** Sorted `CALLS` targets of one caller, read from the repository's persisted graph. */
export function readCallTargets(repoPath: string, caller: string): Promise<string[]> {
  return readRelationTargets(repoPath, caller, 'CALLS');
}

/** Sorted INJECTS target class names for one consumer Class. */
export async function readInjectTargetNames(
  repoPath: string,
  consumerFilePath: string,
  consumerName: string,
): Promise<string[]> {
  const adapter = await import('../../src/core/lbug/lbug-adapter.js');
  await adapter.initLbug(getStoragePaths(repoPath).lbugPath, { skipFts: true });
  try {
    const rows = await adapter.executePrepared(
      'MATCH (a)-[r:CodeRelation]->(b) WHERE r.type = $type AND a.filePath = $file AND a.name = $name ' +
        'RETURN b.name AS target ORDER BY target',
      { type: 'INJECTS', file: consumerFilePath, name: consumerName },
    );
    return rows.map((row) => String(row.target));
  } finally {
    await adapter.closeLbug();
  }
}

export async function readRelationTargets(
  repoPath: string,
  caller: string,
  type: 'CALLS' | 'IMPORTS',
): Promise<string[]> {
  const adapter = await import('../../src/core/lbug/lbug-adapter.js');
  await adapter.initLbug(getStoragePaths(repoPath).lbugPath, { skipFts: true });
  try {
    const rows = await adapter.executePrepared(
      'MATCH (a)-[r:CodeRelation]->(b) WHERE r.type = $type AND a.id = $caller ' +
        'RETURN b.id AS target ORDER BY target',
      { type, caller },
    );
    return rows.map((row) => String(row.target));
  } finally {
    await adapter.closeLbug();
  }
}

export function gitCommitAll(cwd: string, message: string): void {
  const overrides = ['-c', 'user.name=test', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
  const git = fixtureGitExecutable();
  execFileSync(git, [...overrides, 'add', '-A'], { cwd, stdio: 'pipe' });
  execFileSync(git, [...overrides, 'commit', '-q', '-m', message], { cwd, stdio: 'pipe' });
}
