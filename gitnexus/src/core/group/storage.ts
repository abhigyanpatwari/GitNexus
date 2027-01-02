import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { ContractRegistry } from './types.js';
import { writeFileAtomic } from '../../storage/fs-atomic.js';
import { getGlobalDir } from '../../storage/global-dir.js';

export const CONTRACTS_FILE = 'contracts.json';

export function getDefaultGitnexusDir(): string {
  return getGlobalDir();
}

export function getGroupsBaseDir(gitnexusDir?: string): string {
  return path.join(gitnexusDir || getDefaultGitnexusDir(), 'groups');
}

const GROUP_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

export function validateGroupName(name: string): void {
  if (!GROUP_NAME_RE.test(name)) {
    throw new Error(
      `Invalid group name "${name}". Names must start with a letter or digit and contain only [a-zA-Z0-9_-].`,
    );
  }
}

/** `group create` without --force on a name that already has a group.yaml. */
export class GroupExistsError extends Error {
  constructor(public readonly groupName: string) {
    super(`Group "${groupName}" already exists. Use --force to overwrite.`);
    this.name = 'GroupExistsError';
  }
}

export function getGroupDir(gitnexusDir: string, groupName: string): string {
  validateGroupName(groupName);
  return path.join(gitnexusDir, 'groups', groupName);
}

/** The registry path, so callers that stat or watch the file do not respell its name. */
export function getContractRegistryPath(groupDir: string): string {
  return path.join(groupDir, CONTRACTS_FILE);
}

export async function writeContractRegistry(
  groupDir: string,
  registry: ContractRegistry,
): Promise<void> {
  await writeFileAtomic(path.join(groupDir, CONTRACTS_FILE), JSON.stringify(registry, null, 2));
}

export async function readContractRegistry(groupDir: string): Promise<ContractRegistry | null> {
  const filePath = path.join(groupDir, CONTRACTS_FILE);
  try {
    const content = await fsp.readFile(filePath, 'utf-8');
    return JSON.parse(content) as ContractRegistry;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export async function listGroups(gitnexusDir?: string): Promise<string[]> {
  const groupsDir = getGroupsBaseDir(gitnexusDir);
  try {
    const entries = await fsp.readdir(groupsDir, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const yamlPath = path.join(groupsDir, entry.name, 'group.yaml');
        if (fs.existsSync(yamlPath)) {
          names.push(entry.name);
        }
      }
    }
    return names;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

export async function createGroupDir(
  gitnexusDir: string,
  groupName: string,
  force: boolean = false,
): Promise<string> {
  const groupDir = getGroupDir(gitnexusDir, groupName);
  if (fs.existsSync(path.join(groupDir, 'group.yaml')) && !force) {
    throw new GroupExistsError(groupName);
  }
  await fsp.mkdir(groupDir, { recursive: true });

  // Quoted, because YAML reads a name such as 2024 as a number.
  const template = `version: 1
name: ${JSON.stringify(groupName)}
description: ""

repos: {}

links: []

packages: {}

detect:
  http: true
  graphql: false
  grpc: true
  topics: true

matching:
  # exclude_links_paths: [/ping, /health, /healthcheck]
  # exclude_links_param_only_paths: false
`;
  // Always write group.yaml with O_EXCL via `fsp.open(..., 'wx')` —
  // refuses to follow a pre-planted symlink at the target path, closing
  // the TOCTOU window between the existence check (line ~98) and the
  // write that CodeQL js/insecure-temporary-file flags. Under
  // `force=true` we unlink the existing file first (best-effort, no-op
  // when absent) so the subsequent O_EXCL open succeeds AND the same
  // symlink-rejection guarantee holds — this is strictly safer than
  // the previous `flag: force ? 'w' : 'wx'` shape, which silently
  // followed symlinks under force. CodeQL's rule does not recognize
  // the `writeFile(path, content, { flag: 'wx' })` shape as O_EXCL;
  // the explicit open() handle below is what credits the mitigation.
  const yamlPath = path.join(groupDir, 'group.yaml');
  if (force) {
    try {
      await fsp.unlink(yamlPath);
    } catch (err) {
      // ENOENT (file absent) is expected on first run; rethrow anything
      // else so we don't silently mask permission/EBUSY failures.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  // `'wx'` rejects a pre-planted symlink at the path; `0o600` is
  // user-only (no group/world bits) — gitnexus storage is per-user
  // (`~/.gitnexus/...`), so any "other user wants to read this" case is
  // a misconfiguration, not a feature. Keeping the file user-only also
  // satisfies CodeQL's `isSecureMode` predicate (low 6 bits == 0) and
  // closes the js/insecure-temporary-file alert at this site.
  const handle = await fsp.open(yamlPath, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST' && !force) throw new GroupExistsError(groupName);
    throw error;
  });
  try {
    await handle.writeFile(template, 'utf-8');
  } finally {
    await handle.close();
  }
  return groupDir;
}
