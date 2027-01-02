import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { inSeries } from '../../../lib/utils.js';
import { glob } from 'glob';
import { resolveGlobRoot } from '../../ingestion/utils/glob-root.js';
import { logger } from '../../logger.js';
import Parser from 'tree-sitter';
import { createIgnoreFilter } from '../../../config/ignore-service.js';
import type { ContractExtractor, CypherExecutor } from '../contract-extractor.js';
import type { ExtractedContract, RepoHandle } from '../types.js';
import { readSafe } from './fs-utils.js';
import { parseSourceSafe } from '../../tree-sitter/safe-parse.js';
import { createTreeReleaser } from '../../tree-sitter/native-tree-release.js';
import {
  getPluginForFile,
  THRIFT_SCAN_GLOB,
  type ThriftDetection,
} from './thrift-patterns/index.js';

export interface ThriftServiceInfo {
  namespace: string;
  serviceName: string;
  /** Own methods, then those of the services it extends. */
  methods: string[];
  thriftPath: string;
}

export interface ThriftContext {
  namespacesByThrift: Map<string, string>;
  servicesByName: Map<string, ThriftServiceInfo[]>;
}

function normalizeThriftPath(rel: string): string {
  return rel.replace(/\\/g, '/');
}

export function thriftMethodContractId(
  namespace: string,
  serviceName: string,
  methodName: string,
): string {
  const prefix = namespace ? `${namespace}.${serviceName}` : serviceName;
  return `thrift::${prefix}/${methodName}`;
}

export function thriftServiceContractId(namespace: string, serviceName: string): string {
  const prefix = namespace ? `${namespace}.${serviceName}` : serviceName;
  return `thrift::${prefix}/*`;
}

function endOfQuotedString(source: string, start: number): number {
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === '\\') i++;
    else if (source[i] === source[start]) return i + 1;
  }
  return source.length;
}

function endOfComment(source: string, start: number): number {
  if (source.startsWith('/*', start)) {
    const end = source.indexOf('*/', start + 2);
    return end === -1 ? source.length : end + 2;
  }
  const end = source.indexOf('\n', start + 1);
  return end === -1 ? source.length : end;
}

/**
 * Replace Thrift comments and string literals with spaces while preserving
 * newlines and character offsets. Service block scanning can then count braces
 * without being confused by examples or comments inside the IDL. With
 * `keepStrings` only the comments are replaced.
 */
function stripThriftComments(content: string, keepStrings = false): string {
  const start = /\/\/|\/\*|#|["']/g;
  const parts: string[] = [];
  let cursor = 0;
  for (let match = start.exec(content); match; match = start.exec(content)) {
    const at = match.index;
    const quoted = match[0] === '"' || match[0] === "'";
    const end = quoted ? endOfQuotedString(content, at) : endOfComment(content, at);
    start.lastIndex = end;
    if (quoted && keepStrings) continue;
    parts.push(content.slice(cursor, at), content.slice(at, end).replaceAll(/[^\r\n]/g, ' '));
    cursor = end;
  }
  parts.push(content.slice(cursor));
  return parts.join('');
}

function extractNamespace(sanitizedContent: string): string {
  const namespaces: Array<{ language: string; namespace: string }> = [];
  const namespaceRe = /^\s*namespace\s+([A-Za-z_*][\w.*-]*)\s+([A-Za-z_][\w.]*)\s*$/gm;
  let match: RegExpExecArray | null;

  while ((match = namespaceRe.exec(sanitizedContent)) !== null) {
    namespaces.push({ language: match[1], namespace: match[2] });
  }

  return (
    namespaces.find((entry) => entry.language === 'java')?.namespace ??
    namespaces[0]?.namespace ??
    ''
  );
}

interface ServiceBlock {
  name: string;
  /** The name after `extends`: `Base`, or `shared.Base` for one from `shared.thrift`. */
  parent: string | undefined;
  body: string;
}

function extractServiceBlocks(sanitizedContent: string): ServiceBlock[] {
  const results: ServiceBlock[] = [];
  const headerRe = /\bservice\s+([A-Za-z_]\w*)(?:\s+extends\s+([A-Za-z_][\w.]*))?\s*\{/g;
  let headerMatch: RegExpExecArray | null;

  while ((headerMatch = headerRe.exec(sanitizedContent)) !== null) {
    const serviceName = headerMatch[1];
    const bodyStart = headerMatch.index + headerMatch[0].length;
    let depth = 1;
    let pos = bodyStart;

    while (pos < sanitizedContent.length && depth > 0) {
      const ch = sanitizedContent[pos];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      pos++;
    }

    if (depth !== 0) continue;

    results.push({
      name: serviceName,
      parent: headerMatch[2],
      body: sanitizedContent.slice(bodyStart, pos - 1),
    });
  }

  return results;
}

function extractMethods(sanitizedServiceBody: string): string[] {
  const methods: string[] = [];
  const methodRe =
    /(?:^|[;,\n\r])\s*(?:oneway\s+)?[A-Za-z_][\w.]*(?:\s*<[^(){};]*>)?\s+([A-Za-z_]\w*)\s*\(/g;
  let match: RegExpExecArray | null;

  while ((match = methodRe.exec(sanitizedServiceBody)) !== null) {
    methods.push(match[1]);
  }

  return methods;
}

/** The paths a file includes. `sanitizedContent` has the same length as `content`. */
function extractIncludes(content: string, sanitizedContent: string): string[] {
  const withStrings = stripThriftComments(content, true);
  const pathLiteral = /\s*(["'])(.+?)\1/y;
  const paths: string[] = [];
  for (const keyword of sanitizedContent.matchAll(/\binclude\b/g)) {
    pathLiteral.lastIndex = keyword.index + keyword[0].length;
    const match = pathLiteral.exec(withStrings);
    if (match) paths.push(path.posix.normalize(match[2]));
  }
  return paths;
}

// Include ignored and hidden directories, but bound the cost even when
// large dependency trees contain no Thrift files at all.
const MAX_INCLUDE_ENTRIES = 10_000;

async function* listIncludePaths(root: string) {
  const pending = [''];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    const entries = await fs.opendir(path.join(root, dir));
    for await (const entry of entries) {
      const file = path.join(dir, entry.name);
      yield { entry, file };
      if (entry.isDirectory() && entry.name !== '.git') pending.push(file);
    }
  }
}

async function statLink(file: string) {
  try {
    return await fs.stat(file);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
}

// When no relative target exists we don't know the compiler's -I flags.
// Count paths, including ignored files, before considering a suffix unique.
// This names-only walk runs at most once and only for a possible search hit.
// Ignored files are never read or eligible as service definitions.
async function indexThriftPaths(repoPath: string) {
  const pathsByName = new Map<string, string[]>();
  let visited = 0;
  try {
    const root = await resolveGlobRoot(repoPath);
    for await (const { entry, file } of listIncludePaths(root)) {
      if (++visited > MAX_INCLUDE_ENTRIES) {
        logger.warn(
          { limit: MAX_INCLUDE_ENTRIES },
          'Thrift include search exceeded the entry limit. Only relative includes will be resolved.',
        );
        return;
      }
      // A linked directory could hide a matching IDL. For a regular file
      // only the link's own name can shadow a candidate. Never read its contents here.
      if (entry.isSymbolicLink()) {
        const target = await statLink(path.join(root, file));
        if (!target) continue;
        if (!target.isFile()) return;
      } else if (!entry.isFile()) continue;
      const key = entry.name.toLowerCase();
      if (!key.endsWith('.thrift')) continue;
      const relative = normalizeThriftPath(file);
      const group = pathsByName.get(key) ?? [];
      group.push(relative);
      pathsByName.set(key, group);
    }
    return pathsByName;
  } catch {
    // A partial walk cannot establish uniqueness.
    return;
  }
}

async function sameIndexedPath(repoPath: string, file: string, stat: BigIntStats) {
  if (stat.ino === 0n) return false;
  const indexed = await fs.lstat(path.join(repoPath, file), { bigint: true }).catch(() => null);
  return indexed?.ino === stat.ino && indexed.dev === stat.dev;
}

async function matchesIncludeSuffix(repoPath: string, file: string, suffixes: string[]) {
  const candidate = '/' + file;
  if (suffixes.some((suffix) => candidate.endsWith('/' + suffix))) return true;
  // Only a case variant needs a filesystem probe. Check the spelling the
  // compiler would actually look up beneath this possible search directory.
  const folded = candidate.toLowerCase();
  for (const suffix of suffixes) {
    if (!folded.endsWith('/' + suffix.toLowerCase())) continue;
    const root = file.split('/').slice(0, -suffix.split('/').length);
    const requested = path.join(repoPath, ...root, suffix);
    const stat = await fs.lstat(requested, { bigint: true }).catch(() => null);
    if (stat && (await sameIndexedPath(repoPath, file, stat))) return true;
  }
  return false;
}

function searchIncludePaths(repoPath: string) {
  let index: ReturnType<typeof indexThriftPaths> | undefined;
  return async (suffixes: string[], candidate: string) => {
    index ??= indexThriftPaths(repoPath);
    const pathsByName = await index;
    const files = pathsByName?.get(path.posix.basename(candidate).toLowerCase());
    if (!files?.includes(candidate)) return false;
    for (const file of files) {
      if (file !== candidate && (await matchesIncludeSuffix(repoPath, file, suffixes)))
        return false;
    }
    return true;
  };
}

// A case-insensitive lookup can return an indexed file with a different spelling.
// Keep an unrelated file as a shadow, even if its name differs only in case.
async function relativeIncludes(
  repoPath: string,
  paths: string[],
  candidates: ThriftServiceInfo[],
) {
  const relative = new Set<string>();
  await inSeries(paths, async (file) => {
    const stat = await fs.lstat(path.join(repoPath, file), { bigint: true }).catch(() => null);
    if (!stat) return;
    const match = candidates.find(
      ({ thriftPath }) => thriftPath.toLowerCase() === file.toLowerCase(),
    );
    if (
      match &&
      file !== match.thriftPath &&
      stat.isFile() &&
      (await sameIndexedPath(repoPath, match.thriftPath, stat))
    ) {
      relative.add(match.thriftPath);
      return;
    }
    relative.add(file);
  });
  return relative;
}

/** The service a name after `extends` stands for, or undefined when it is missing or ambiguous. */
async function findParentService(
  repoPath: string,
  parent: string,
  childPath: string,
  includes: string[],
  servicesByName: ThriftContext['servicesByName'],
  isUnique: ReturnType<typeof searchIncludePaths>,
): Promise<ThriftServiceInfo | undefined> {
  const dot = parent.lastIndexOf('.');
  const candidates = servicesByName.get(parent.slice(dot + 1)) ?? [];
  if (dot === -1) return candidates.find((info) => info.thriftPath === childPath);

  const fileName = `${parent.slice(0, dot)}.thrift`;
  const matching = includes.filter((entry) => path.posix.basename(entry) === fileName);
  // An existing relative include shadows all search folders, even when
  // ignored, unreadable, or missing the service in question.
  const paths = matching.map((entry) => path.posix.join(path.posix.dirname(childPath), entry));
  // An include outside the checkout may shadow any -I candidate. Do not probe
  // external files or guess that a local file with the same suffix is its target.
  if (
    paths.some((file) => file.startsWith('../')) ||
    matching.some((entry) => path.posix.isAbsolute(entry))
  )
    return undefined;
  const relative = await relativeIncludes(repoPath, paths, candidates);
  if (relative.size > 0) {
    return relative.size === 1
      ? candidates.find((info) => relative.has(info.thriftPath))
      : undefined;
  }
  // The compiler also searches the folders of its `-I` option, which are unknown here.
  // A bare filename has no directory evidence. An unindexed -I directory
  // could hide a same-named service in the repository.
  const ends = matching
    .map((entry) => entry.replace(/^(?:\.\.\/)+/, ''))
    .filter((entry) => entry.includes('/'));
  if (ends.length === 0) return;
  let searched: ThriftServiceInfo | undefined;
  for (const info of candidates) {
    if (!(await matchesIncludeSuffix(repoPath, info.thriftPath, ends))) continue;
    if (searched) return;
    searched = info;
  }
  if (searched && (await isUnique(ends, searched.thriftPath))) return searched;
}

function thriftSourceScanSymbolUid(
  contractId: string,
  role: 'provider' | 'consumer',
  filePath: string,
  symbolName: string,
): string {
  const contractKey = contractId.startsWith('thrift::')
    ? contractId.slice('thrift::'.length)
    : contractId;
  return ['source-scan::thrift', role, contractKey, normalizeThriftPath(filePath), symbolName].join(
    '::',
  );
}

function makeContract(
  cid: string,
  role: 'provider' | 'consumer',
  filePath: string,
  symbolName: string,
  confidence: number,
  meta: Record<string, unknown>,
): ExtractedContract {
  return {
    contractId: cid,
    type: 'thrift',
    role,
    symbolUid: thriftSourceScanSymbolUid(cid, role, filePath, symbolName),
    symbolRef: { filePath: normalizeThriftPath(filePath), name: symbolName },
    symbolName,
    confidence,
    meta: { ...meta, extractionStrategy: 'source_scan' },
  };
}

function inheritServiceMethods(direct: ReadonlyMap<ThriftServiceInfo, ThriftServiceInfo>) {
  // Read only declarations while walking a chain. An earlier expansion
  // must not cause all of its ancestors to be copied again at every step.
  const declared = new Map([...direct.keys()].map((info) => [info, info.methods]));
  for (const service of direct.keys()) {
    const ancestors = new Set([service]);
    const methods = new Set<string>();
    for (const info of ancestors) {
      for (const method of declared.get(info) ?? info.methods) methods.add(method);
      const parent = direct.get(info);
      if (parent) ancestors.add(parent);
    }
    service.methods = [...methods];
  }
}

export async function buildThriftContext(repoPath: string): Promise<ThriftContext> {
  const thriftIgnoreFilter = await createIgnoreFilter(repoPath);
  const thriftFiles = await glob('**/*.thrift', {
    cwd: await resolveGlobRoot(repoPath),
    absolute: false,
    nodir: true,
    ignore: thriftIgnoreFilter,
  });
  const namespacesByThrift = new Map<string, string>();
  const servicesByName = new Map<string, ThriftServiceInfo[]>();
  const parents = new Map<ThriftServiceInfo, string>();
  const includesByThrift = new Map<string, string[]>();

  for (const rel of thriftFiles) {
    const thriftPath = normalizeThriftPath(rel);
    const content = readSafe(repoPath, rel);
    if (!content) continue;

    const sanitized = stripThriftComments(content);
    const namespace = extractNamespace(sanitized);
    namespacesByThrift.set(thriftPath, namespace);
    includesByThrift.set(thriftPath, extractIncludes(content, sanitized));

    for (const block of extractServiceBlocks(sanitized)) {
      const methods = extractMethods(block.body);
      const info: ThriftServiceInfo = {
        namespace,
        serviceName: block.name,
        methods,
        thriftPath,
      };
      const existing = servicesByName.get(block.name) ?? [];
      existing.push(info);
      servicesByName.set(block.name, existing);
      if (block.parent) parents.set(info, block.parent);
    }
  }

  const direct = new Map<ThriftServiceInfo, ThriftServiceInfo>();
  const isUnique = searchIncludePaths(repoPath);
  for (const [child, parent] of parents) {
    const includes = includesByThrift.get(child.thriftPath) ?? [];
    const found = await findParentService(
      repoPath,
      parent,
      child.thriftPath,
      includes,
      servicesByName,
      isUnique,
    );
    if (found) direct.set(child, found);
  }

  inheritServiceMethods(direct);

  return { namespacesByThrift, servicesByName };
}

export class ThriftExtractor implements ContractExtractor {
  type = 'thrift' as const;

  async canExtract(_repo: RepoHandle): Promise<boolean> {
    return true;
  }

  async extract(
    _dbExecutor: CypherExecutor | null,
    repoPath: string,
    _repo: RepoHandle,
  ): Promise<ExtractedContract[]> {
    const out: ExtractedContract[] = [];
    const context = await buildThriftContext(repoPath);

    for (const infos of context.servicesByName.values()) {
      for (const info of infos) {
        for (const methodName of info.methods) {
          const symbolName = `${info.serviceName}.${methodName}`;
          out.push(
            makeContract(
              thriftMethodContractId(info.namespace, info.serviceName, methodName),
              'provider',
              info.thriftPath,
              symbolName,
              0.85,
              {
                namespace: info.namespace,
                service: info.serviceName,
                method: methodName,
                source: 'thrift_idl',
              },
            ),
          );
        }
      }
    }

    const sourceIgnoreFilter = await createIgnoreFilter(repoPath);
    const sourceFiles = await glob(THRIFT_SCAN_GLOB, {
      cwd: await resolveGlobRoot(repoPath),
      absolute: false,
      nodir: true,
      ignore: sourceIgnoreFilter,
    });

    const parser = new Parser();
    const releaseTrees = createTreeReleaser();
    await inSeries(sourceFiles, async (rel) => {
      const plugin = getPluginForFile(rel);
      if (!plugin) return;
      const content = readSafe(repoPath, rel);
      if (!content) return;

      let detections: ThriftDetection[] = [];
      // Lets the previous files' dropped trees be freed (see native-tree-release.ts).
      await releaseTrees();
      try {
        parser.setLanguage(plugin.language);
        const tree = parseSourceSafe(parser, content);
        detections = plugin.scan(tree);
      } catch {
        return;
      }

      for (const detection of detections) {
        const contract = this.detectionToContract(detection, rel, context);
        if (contract) out.push(contract);
      }
    });

    return this.dedupe(out);
  }

  private detectionToContract(
    detection: ThriftDetection,
    filePath: string,
    context: ThriftContext,
  ): ExtractedContract | null {
    const candidates = context.servicesByName.get(detection.serviceName) ?? [];
    if (candidates.length > 1) return null;

    const info = candidates[0];
    if (info) {
      if (!info.methods.includes(detection.methodName)) return null;
      return makeContract(
        thriftMethodContractId(info.namespace, info.serviceName, detection.methodName),
        detection.role,
        filePath,
        detection.symbolName,
        detection.confidenceWithIdl,
        {
          namespace: info.namespace,
          service: info.serviceName,
          method: detection.methodName,
          source: detection.source,
        },
      );
    }

    if (
      detection.role !== 'consumer' ||
      !detection.methodName ||
      !detection.usesGeneratedServiceMember ||
      detection.confidenceWithoutIdl <= 0
    ) {
      return null;
    }
    return makeContract(
      thriftMethodContractId('', detection.serviceName, detection.methodName),
      detection.role,
      filePath,
      detection.symbolName,
      detection.confidenceWithoutIdl,
      {
        service: detection.serviceName,
        method: detection.methodName,
        source: 'java_thrift_consumer_weak',
      },
    );
  }

  private dedupe(items: ExtractedContract[]): ExtractedContract[] {
    const byKey = new Map<string, ExtractedContract>();
    for (const c of items) {
      const key = `${c.contractId}|${c.role}|${c.symbolRef.filePath}|${c.symbolName}`;
      const existing = byKey.get(key);
      if (!existing || c.confidence > existing.confidence) {
        byKey.set(key, c);
      }
    }
    return Array.from(byKey.values());
  }
}
