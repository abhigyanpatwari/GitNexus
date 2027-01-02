import fs from 'node:fs/promises';
import path from 'node:path';
import type { CypherExecutor } from '../contract-extractor.js';
import type { GroupManifestLink, ContractRole } from '../types.js';
import { findWorkspaceSources } from './workspace-files.js';
import type { WorkspacePackage } from '../../ingestion/language-provider.js';
import { getMaxFileSizeBytes } from '../../ingestion/utils/max-file-size.js';
import { readSafeBounded } from './fs-utils.js';
import { ParseTimeoutError } from '../../tree-sitter/safe-parse.js';

import { logger } from '../../logger.js';
interface GoModuleMeta {
  modulePath: string;
  groupPath: string;
  repoPath: string;
  requires: string[];
}

interface ImportedSymbol {
  modulePath: string;
  symbolName: string;
  filePath: string;
}

async function parseGoMod(
  repoPath: string,
): Promise<{ modulePath: string; requires: string[] } | null> {
  const goModPath = path.join(repoPath, 'go.mod');
  let content: string;
  try {
    content = await fs.readFile(goModPath, 'utf-8');
  } catch {
    return null;
  }

  const moduleMatch = content.match(/^module\s+(\S+)/m);
  if (!moduleMatch) return null;
  const modulePath = moduleMatch[1];

  const requires: string[] = [];

  // Single-line: require github.com/org/repo v1.2.3
  const singleReqs = content.matchAll(/^require\s+(\S+)\s+/gm);
  for (const m of singleReqs) requires.push(m[1]);

  // Block: require ( ... )
  const blockReqs = content.matchAll(/^require\s*\(\s*\n([\s\S]*?)\)/gm);
  for (const block of blockReqs) {
    const lines = block[1].split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//')) continue;
      const parts = trimmed.split(/\s+/);
      if (parts[0]) requires.push(parts[0]);
    }
  }

  // replace directives (local path deps)
  const replaceLines = content.matchAll(/^replace\s+(\S+)\s+=>\s+\.\//gm);
  for (const m of replaceLines) {
    if (!requires.includes(m[1])) requires.push(m[1]);
  }

  const replaceBlocks = content.matchAll(/^replace\s*\(\s*\n([\s\S]*?)\)/gm);
  for (const block of replaceBlocks) {
    const lines = block[1].split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//')) continue;
      const match = trimmed.match(/^(\S+)\s+=>\s+\.\//);
      if (match && !requires.includes(match[1])) requires.push(match[1]);
    }
  }

  return { modulePath, requires: [...new Set(requires)] };
}

// Cache the directory listing and each requested package for this discovery run.
function workspacePackages() {
  const files = new Map<string, Map<string, string[]>>();
  const cache = new Map<string, WorkspacePackage[]>();
  return async (repo: string, subdir: string): Promise<WorkspacePackage[]> => {
    const key = `${repo}\0${subdir}`;
    const cached = cache.get(key);
    if (cached) return cached;
    let dirs = files.get(repo);
    if (!dirs) {
      dirs = new Map();
      for (const file of await findGoFiles(repo)) {
        const folder = path.posix.dirname(file);
        const entries = dirs.get(folder) ?? [];
        entries.push(file);
        dirs.set(folder, entries);
      }
      files.set(repo, dirs);
    }
    const { getProviderForFile } = await import('../../ingestion/languages/index.js');
    const result: WorkspacePackage[] = [];
    for (const file of dirs.get(subdir || '.') ?? []) {
      const source = await readSafeBounded(repo, file, getMaxFileSizeBytes());
      const pkg = source && getProviderForFile(file)?.readWorkspacePackage?.(source, file);
      if (pkg) result.push(pkg);
    }
    cache.set(key, result);
    return result;
  };
}

function compatibleNames(
  entry: GoImport,
  packages: readonly WorkspacePackage[],
  content: string,
  file: string,
) {
  // A known incompatible package must not come back under a guessed name.
  if (!packages.length) return [importName(entry)];
  const names = new Set<string>();
  for (const pkg of packages) {
    const local = entry.alias ?? pkg.name;
    if (!names.has(local) && pkg.availableTo(content, file)) names.add(local);
  }
  return names;
}

async function importOwners(
  imports: readonly GoImport[],
  content: string,
  file: string,
  knownModules: Map<string, string>,
  packageNames: ReturnType<typeof workspacePackages>,
) {
  const owners = new Map<string, string | null>();
  for (const entry of imports) {
    const { importPath } = entry;
    const matched = entry.matched;
    const repo = matched && knownModules.get(matched);
    if (!matched || !repo) {
      if (entry.alias) owners.set(entry.alias, null);
      continue;
    }
    const subdir = importPath.slice(matched.length + 1);
    const packages = await packageNames(repo, subdir);
    for (const name of compatibleNames(entry, packages, content, file)) {
      owners.set(name, owners.has(name) ? null : matched);
    }
  }
  return owners;
}

/** `knownModules` maps the path of each module to the folder of its repository. */
async function scanGoImports(
  repoPath: string,
  knownModules: Map<string, string>,
  packageNames: ReturnType<typeof workspacePackages>,
): Promise<ImportedSymbol[]> {
  const results: ImportedSymbol[] = [];
  const { getProviderForFile } = await import('../../ingestion/languages/index.js');
  const sourceFiles = await findGoFiles(repoPath);

  for (const relFile of sourceFiles) {
    const content = await readSafeBounded(repoPath, relFile, getMaxFileSizeBytes());
    if (!content?.includes('import')) continue;
    try {
      const imports: GoImport[] = [];
      const refs = getProviderForFile(relFile)?.readWorkspaceImports?.(
        content,
        relFile,
        (importPath, alias) => {
          const matched = findMatchingModule(importPath, knownModules);
          imports.push({ importPath, alias, matched });
          return Boolean(matched && knownModules.get(matched));
        },
      );
      if (!refs?.length) continue;
      const owners = await importOwners(imports, content, relFile, knownModules, packageNames);
      for (const { name } of refs) {
        const [pkg, symbolName] = name.split('.');
        const modulePath = owners.get(pkg);
        if (modulePath) results.push({ modulePath, symbolName, filePath: relFile });
      }
    } catch (error) {
      if (!(error instanceof ParseTimeoutError)) throw error;
      logger.warn({ file: relFile }, 'Skipping workspace imports after parse timeout');
    }
  }

  return results;
}

interface GoImport {
  importPath: string;
  matched: string | null;
  /** The name in front of the path, for example `cfg` in `import cfg "org/config"`. */
  alias: string | undefined;
}

/** The name an import most likely has in its file: `lib` for `org/lib/v2`. */
function importName({ importPath, alias }: GoImport): string {
  return (
    alias ??
    importPath
      .replace(/\/v\d+$/, '')
      .split('/')
      .pop() ??
    ''
  );
}

/** The module an import belongs to: `org/lib/v2`, not `org/lib`, for `org/lib/v2/types`. */
function findMatchingModule(importPath: string, knownModules: Map<string, string>): string | null {
  let longest: string | null = null;
  for (const modPath of knownModules.keys()) {
    if (importPath !== modPath && !importPath.startsWith(modPath + '/')) continue;
    if (longest === null || modPath.length > longest.length) longest = modPath;
  }
  return longest;
}

function findGoFiles(repoPath: string): Promise<string[]> {
  return findWorkspaceSources(repoPath, 'gomod');
}

export interface GoWorkspaceResult {
  links: GroupManifestLink[];
  discoveredModules: Map<string, GoModuleMeta>;
}

export async function extractGoWorkspaceLinks(
  repos: Record<string, string>,
  repoPaths: Map<string, string>,
  _dbExecutors?: Map<string, CypherExecutor>,
): Promise<GoWorkspaceResult> {
  const modulesByPath = new Map<string, GoModuleMeta>();
  const modulesByGroupPath = new Map<string, GoModuleMeta>();

  for (const [groupPath] of Object.entries(repos)) {
    const repoPath = repoPaths.get(groupPath);
    if (!repoPath) continue;

    const manifest = await parseGoMod(repoPath);
    if (!manifest) continue;

    const meta: GoModuleMeta = {
      modulePath: manifest.modulePath,
      groupPath,
      repoPath,
      requires: manifest.requires,
    };
    const existing = modulesByPath.get(manifest.modulePath);
    if (existing) {
      logger.warn(
        `[go-workspace-extractor] duplicate module "${manifest.modulePath}" in "${groupPath}" and "${existing.groupPath}" — skipping "${groupPath}"`,
      );
      continue;
    }
    modulesByPath.set(manifest.modulePath, meta);
    modulesByGroupPath.set(groupPath, meta);
  }

  const links: GroupManifestLink[] = [];
  const seen = new Set<string>();

  const packageNames = workspacePackages();
  for (const [, mod] of modulesByGroupPath) {
    const groupModDeps = mod.requires.filter((r) => modulesByPath.has(r));
    if (groupModDeps.length === 0) continue;

    const knownModules = new Map<string, string>();
    // An external nested module also shadows the in-group parent.
    for (const dep of mod.requires) {
      knownModules.set(dep, modulesByPath.get(dep)?.repoPath ?? '');
    }

    // The current module also shadows a required parent, but never provides a cross-repo link.
    knownModules.set(mod.modulePath, '');

    const imports = await scanGoImports(mod.repoPath, knownModules, packageNames);

    for (const imp of imports) {
      const providerMod = modulesByPath.get(imp.modulePath);
      if (!providerMod) continue;

      const qualifiedContract = `${imp.modulePath}::${imp.symbolName}`;
      const key = `${mod.groupPath}→${providerMod.groupPath}::${qualifiedContract}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const link: GroupManifestLink = {
        from: providerMod.groupPath,
        to: mod.groupPath,
        type: 'custom',
        contract: qualifiedContract,
        role: 'provider' as ContractRole,
      };
      links.push(link);
    }
  }

  return { links, discoveredModules: modulesByGroupPath };
}
