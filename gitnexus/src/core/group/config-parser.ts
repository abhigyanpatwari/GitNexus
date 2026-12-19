import { createRequire } from 'node:module';
import { markFault } from '../fault-class.js';
import type {
  ContractRole,
  GroupConfig,
  GroupManifestLink,
  ManifestContractType,
} from './types.js';

const _require = createRequire(import.meta.url);
const yaml = _require('js-yaml') as typeof import('js-yaml');

const VALID_CONTRACT_TYPES: ManifestContractType[] = [
  'http',
  'grpc',
  'thrift',
  'topic',
  'lib',
  'custom',
  'include',
];
const VALID_ROLES: ContractRole[] = ['provider', 'consumer'];

// Defaults matter for backward compatibility: any group.yaml that omits a
// `detect.<type>` key inherits its value from this constant. Adding a new
// extractor that defaults to `true` silently changes the behavior of every
// existing group on the next sync. New extractors must default to `false`
// (opt-in) so operators consciously enable them via group.yaml.
//
// `includes`: opt-in. The C/C++ IncludeExtractor (PR #1156) ships disabled by
// default; enable with `detect.includes: true` for groups containing C/C++
// repos that need cross-repo header tracking.
const DEFAULT_DETECT = {
  http: true,
  graphql: false,
  grpc: true,
  thrift: true,
  topics: true,
  includes: false,
  workspace_deps: false,
};

const DEFAULT_MATCHING = {
  exclude_links_paths: [] as string[],
  exclude_links_param_only_paths: false,
};

export function parseGroupConfig(yamlContent: string): GroupConfig {
  const raw = yaml.load(yamlContent, { schema: yaml.JSON_SCHEMA }) as Record<string, unknown>;

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid YAML: expected an object');
  }

  if (raw.version === undefined) throw new Error('version is required in group.yaml');
  if (raw.version !== 1) {
    throw new Error(`Unsupported group.yaml version: ${raw.version}. Expected 1.`);
  }
  if (!raw.name || typeof raw.name !== 'string') throw new Error('name is required in group.yaml');
  if (!raw.repos || typeof raw.repos !== 'object' || Array.isArray(raw.repos)) {
    throw new Error('repos is required in group.yaml (must be a mapping)');
  }

  const reposRaw = raw.repos as Record<string, unknown>;
  const repos: Record<string, string> = {};
  for (const [memberPath, registryName] of Object.entries(reposRaw)) {
    if (typeof registryName !== 'string' || registryName.trim() === '') {
      throw new Error(
        `repos["${memberPath}"] must be a non-empty registry name string, not ${typeof registryName}`,
      );
    }
    repos[memberPath] = registryName.trim();
  }
  const repoPaths = new Set(Object.keys(repos));

  const rawLinks = (raw.links as unknown[]) || [];
  const links: GroupManifestLink[] = rawLinks.map((l: unknown, i: number) => {
    const link = l as Record<string, unknown>;
    if (!link.from || !repoPaths.has(link.from as string)) {
      throw new Error(`links[${i}].from "${link.from}" does not match any repo path in group`);
    }
    if (!link.to || !repoPaths.has(link.to as string)) {
      throw new Error(`links[${i}].to "${link.to}" does not match any repo path in group`);
    }
    if (!VALID_CONTRACT_TYPES.includes(link.type as ManifestContractType)) {
      throw new Error(
        `links[${i}].type "${link.type}" is invalid. Expected: ${VALID_CONTRACT_TYPES.join(', ')}`,
      );
    }
    if (!VALID_ROLES.includes(link.role as ContractRole)) {
      throw new Error(`links[${i}].role "${link.role}" is invalid. Expected: provider | consumer`);
    }
    if (
      link.contract === undefined ||
      link.contract === null ||
      String(link.contract).trim() === ''
    ) {
      throw new Error(`links[${i}].contract is required`);
    }
    return {
      from: link.from as string,
      to: link.to as string,
      type: link.type as ManifestContractType,
      contract: String(link.contract),
      role: link.role as ContractRole,
    };
  });

  const rawDetect = raw.detect;
  if (
    rawDetect !== undefined &&
    (!rawDetect || typeof rawDetect !== 'object' || Array.isArray(rawDetect))
  ) {
    throw new Error('detect must be a mapping');
  }
  for (const [key, value] of Object.entries((rawDetect as Record<string, unknown>) || {})) {
    if (key in DEFAULT_DETECT && typeof value !== 'boolean') {
      throw new Error(`detect.${key} must be true or false`);
    }
  }
  const detect = {
    ...DEFAULT_DETECT,
    http_client_aliases: [] as string[],
    ...(rawDetect as object),
  };
  if (!Array.isArray(detect.http_client_aliases)) {
    throw new TypeError('detect.http_client_aliases must be an array of strings');
  }
  detect.http_client_aliases.forEach((alias, i) => {
    if (typeof alias !== 'string') {
      throw new TypeError(`detect.http_client_aliases[${i}] must be a string`);
    }
  });
  const matching = { ...DEFAULT_MATCHING, ...((raw.matching as object) || {}) };
  const packages = (raw.packages as Record<string, Record<string, string>>) || {};

  return {
    version: 1,
    name: raw.name as string,
    description: (raw.description as string) || '',
    repos,
    links,
    packages,
    detect,
    matching,
  };
}

export class GroupNotFoundError extends Error {
  constructor(public readonly groupName: string) {
    super(`Group "${groupName}" not found`);
    this.name = 'GroupNotFoundError';
    markFault(this, 'client');
  }
}

/** The file-name length limit (NAME_MAX) of common filesystems. */
const MAX_FILE_NAME_BYTES = 255;

/**
 * Whether `err` is ENAMETOOLONG because the group name itself is over the
 * file-name limit. The server builds the rest of a group path; the caller
 * supplies only the name, which GROUP_NAME_RE restricts to safe characters but
 * not in length. Only such a name is the caller's; an over-long root is not.
 */
export function groupNameTooLong(err: unknown, groupName: string): boolean {
  return (
    (err as NodeJS.ErrnoException | null)?.code === 'ENAMETOOLONG' &&
    Buffer.byteLength(groupName) > MAX_FILE_NAME_BYTES
  );
}

/**
 * Whether the nearest existing level of `groupDir`, walking up to the root of
 * the filesystem, is not a directory or cannot be inspected.
 */
async function groupPathBlocked(
  fsp: typeof import('node:fs/promises'),
  path: typeof import('node:path'),
  groupDir: string,
): Promise<boolean> {
  const failure = (err: unknown) => err as NodeJS.ErrnoException;
  let dir = groupDir;
  for (;;) {
    const entry = await fsp.stat(dir).catch(failure);
    if (!(entry instanceof Error)) return !entry.isDirectory();
    if (entry.code !== 'ENOENT') return true;
    const link = await fsp.lstat(dir).catch(failure);
    if (!(link instanceof Error) || link.code !== 'ENOENT') return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Whether `fileName` is absent from the group at `groupDir` on intact storage:
 * it is not even a broken link, and the nearest existing level of the group
 * path is a directory. Windows reports ENOENT, not ENOTDIR, when the group
 * directory or one of its ancestors is a file, so a read failing with ENOENT
 * alone does not tell a missing file from broken storage.
 */
export async function groupFileMissing(groupDir: string, fileName: string): Promise<boolean> {
  const fsp = await import('node:fs/promises');
  const path = await import('node:path');
  const entry = await fsp
    .lstat(path.join(groupDir, fileName))
    .catch((e: unknown) => e as NodeJS.ErrnoException);
  if (!(entry instanceof Error) || entry.code !== 'ENOENT') return false;
  return !(await groupPathBlocked(fsp, path, groupDir));
}

/** The files a group sync writes, in the order it writes them. */
const GROUP_SYNC_OUTPUTS = ['contracts.json', 'bridge.lbug', 'meta.json'];

/**
 * Whether the group at `groupDir` was never synced: none of the files a sync
 * writes is there, on intact storage. Once one of them is, a sync ran, and
 * another one missing was lost or never written by a failed sync.
 */
export async function groupNeverSynced(groupDir: string): Promise<boolean> {
  const missing = await Promise.all(
    GROUP_SYNC_OUTPUTS.map((file) => groupFileMissing(groupDir, file)),
  );
  return missing.every(Boolean);
}

export async function loadGroupConfig(groupDir: string): Promise<GroupConfig> {
  const fsp = await import('node:fs/promises');
  const path = await import('node:path');
  const yamlPath = path.join(groupDir, 'group.yaml');
  let content: string;
  try {
    content = await fsp.readFile(yamlPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      if (!(await groupFileMissing(groupDir, 'group.yaml'))) throw err;
      throw new GroupNotFoundError(path.basename(groupDir));
    }
    if (groupNameTooLong(err, path.basename(groupDir))) throw markFault(err, 'client');
    throw err;
  }
  return parseGroupConfig(content);
}
