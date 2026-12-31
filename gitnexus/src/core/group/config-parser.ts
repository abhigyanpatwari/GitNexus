import { createRequire } from 'node:module';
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
  dubbo: false,
  topics: true,
  socketio: false,
  includes: false,
  workspace_deps: false,
  laravel_queues: false,
};

const DEFAULT_MATCHING = {
  exclude_links_paths: [] as string[],
  exclude_links_param_only_paths: false,
};

function parseDetect(rawDetect: unknown) {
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
  return detect;
}

function parseServerOrigins(input: unknown, repos: Record<string, string>) {
  const servers: Record<string, string> = {};

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('socketio_servers must map server source files to HTTP(S) origins');
  }
  for (const [file, value] of Object.entries(input)) {
    const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
    if (
      !url ||
      !['https:', 'http:'].includes(url.protocol) ||
      url.origin !== value ||
      file.split('/').some((part) => part === '' || part === '.' || part === '..') ||
      !Object.keys(repos).some((repo) => file.startsWith(repo + '/'))
    ) {
      throw new Error(
        `Invalid socketio_servers entry for ${file}: expected a member/file and canonical HTTP(S) origin`,
      );
    }
    if (Object.values(servers).includes(url.origin))
      throw new Error(`Duplicate Socket.IO server origin: ${url.origin}`);
    servers[file] = url.origin;
  }

  return servers;
}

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
    if (link.type === 'laravel_queue') {
      throw new Error(
        `links[${i}].type "laravel_queue" is not supported for manual links; use detect.laravel_queues and laravel_queues instead`,
      );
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

  const detect = parseDetect(raw.detect);
  const matching = { ...DEFAULT_MATCHING, ...((raw.matching as object) || {}) };
  const packages = (raw.packages as Record<string, Record<string, string>>) || {};
  const laravel_queues = parseLaravelQueues(raw.laravel_queues, repoPaths);

  return {
    ...(raw.socketio_servers === undefined
      ? {}
      : { socketio_servers: parseServerOrigins(raw.socketio_servers, repos) }),
    version: 1,
    name: raw.name as string,
    description: (raw.description as string) || '',
    repos,
    links,
    packages,
    ...(Object.keys(laravel_queues).length === 0 ? {} : { laravel_queues }),
    detect,
    matching,
  };
}

function normalizeLaravelAppRoot(rawRoot: string): string {
  let norm = rawRoot.trim().replaceAll('\\', '/').replace(/\/+/g, '/');
  while (norm.startsWith('./')) norm = norm.slice(2);
  norm = norm.replace(/\/+$/, '');
  return norm === '.' ? '' : norm;
}

function setOwnProperty<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function parseLaravelQueues(
  raw: unknown,
  repoPaths: ReadonlySet<string>,
): Record<string, Record<string, Record<string, string>>> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('laravel_queues must be a mapping');
  }
  const out: Record<string, Record<string, Record<string, string>>> = {};
  for (const [member, apps] of Object.entries(raw as Record<string, unknown>)) {
    if (!repoPaths.has(member)) {
      throw new Error(`laravel_queues member "${member}" does not match any repo path in group`);
    }
    if (!apps || typeof apps !== 'object' || Array.isArray(apps)) {
      throw new Error(`laravel_queues["${member}"] must be a mapping of app roots`);
    }
    const appMap: Record<string, Record<string, string>> = {};
    for (const [appRoot, connections] of Object.entries(apps as Record<string, unknown>)) {
      if (!connections || typeof connections !== 'object' || Array.isArray(connections)) {
        throw new Error(`laravel_queues["${member}"]["${appRoot}"] must be a mapping`);
      }
      const normalizedRoot = normalizeLaravelAppRoot(appRoot);
      if (Object.prototype.hasOwnProperty.call(appMap, normalizedRoot)) {
        throw new Error(
          `Duplicate laravel_queues app root "${appRoot}" (normalized to "${normalizedRoot}") for member "${member}"`,
        );
      }
      const connMap: Record<string, string> = {};
      for (const [connection, brokerId] of Object.entries(connections as Record<string, unknown>)) {
        if (typeof brokerId !== 'string' || brokerId.trim() === '') {
          throw new Error(
            `laravel_queues["${member}"]["${appRoot}"]["${connection}"] must be a non-empty broker id string`,
          );
        }
        setOwnProperty(connMap, connection, brokerId.trim());
      }
      setOwnProperty(appMap, normalizedRoot, connMap);
    }
    setOwnProperty(out, member, appMap);
  }
  return out;
}

export class GroupNotFoundError extends Error {
  constructor(public readonly groupName: string) {
    super(`Group "${groupName}" not found`);
    this.name = 'GroupNotFoundError';
  }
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
      throw new GroupNotFoundError(path.basename(groupDir));
    }
    throw err;
  }
  return parseGroupConfig(content);
}
