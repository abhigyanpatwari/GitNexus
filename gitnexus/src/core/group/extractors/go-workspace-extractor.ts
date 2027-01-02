import fs from 'node:fs/promises';
import path from 'node:path';
import type { CypherExecutor } from '../contract-extractor.js';
import type { GroupManifestLink, ContractRole } from '../types.js';
import { findWorkspaceSources } from './workspace-files.js';
import type { WorkspacePackage } from '../../ingestion/language-provider.js';
import { getMaxFileSizeBytes } from '../../ingestion/utils/max-file-size.js';
import { readSafeBounded } from './fs-utils.js';
import { ParseTimeoutError } from '../../tree-sitter/safe-parse.js';
import { createTreeReleaser } from '../../tree-sitter/native-tree-release.js';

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
  providerFiles: string[];
}

type PackageSource = { pkg: WorkspacePackage; file: string };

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
  const releaseTrees = createTreeReleaser();
  const files = new Map<string, Map<string, string[]>>();
  const cache = new Map<string, PackageSource[]>();
  return async (repo: string, subdir: string): Promise<PackageSource[]> => {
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
    const result: PackageSource[] = [];
    for (const file of dirs.get(subdir || '.') ?? []) {
      await releaseTrees();
      const source = await readSafeBounded(repo, file, getMaxFileSizeBytes());
      const pkg = source && getProviderForFile(file)?.readWorkspacePackage?.(source, file);
      if (pkg) result.push({ pkg, file });
    }
    cache.set(key, result);
    return result;
  };
}

function compatibleNames(
  entry: GoImport,
  packages: readonly PackageSource[],
  content: string,
  file: string,
) {
  // A known incompatible package must not come back under a guessed name.
  const names = new Map<string, PackageSource[]>();
  if (!packages.length) names.set(importName(entry), []);
  for (const source of packages) {
    const { pkg } = source;
    if (!pkg.availableTo(content, file)) continue;
    const local = entry.alias ?? pkg.name;
    const files = names.get(local) ?? [];
    files.push(source);
    names.set(local, files);
  }
  return names;
}

async function findImportPackage(
  entry: GoImport,
  knownModules: Map<string, string>,
  packageNames: ReturnType<typeof workspacePackages>,
) {
  const { matched, importPath } = entry;
  const repo = matched && knownModules.get(matched);
  if (!matched || !repo) return;
  const packages = await packageNames(repo, importPath.slice(matched.length + 1));
  if (packages.length) return { modulePath: matched, packages };

  // A longer workspace prefix need not contain the package. Never look
  // through an external module or the importing module itself.
  for (const parent of parentModules(importPath, matched, knownModules)) {
    const candidate = knownModules.get(parent);
    if (!candidate) break;
    const sources = await packageNames(candidate, importPath.slice(parent.length + 1));
    if (sources.length) return { modulePath: parent, packages: sources };
  }
  return { modulePath: matched, packages };
}

async function importOwners(
  imports: readonly GoImport[],
  content: string,
  file: string,
  knownModules: Map<string, string>,
  packageNames: ReturnType<typeof workspacePackages>,
) {
  type Owner = { modulePath: string; sources: PackageSource[] };
  const owners = new Map<string, Owner | null>();
  const alternatives = new Map<string, Owner | null>();
  for (const entry of imports) {
    const resolved = await findImportPackage(entry, knownModules, packageNames);
    if (!resolved) {
      // An outside import may own a name that is only one of several
      // build-specific alternatives in a workspace dependency.
      const reserved = entry.alias ? owners : alternatives;
      reserved.set(importName(entry), null);
      continue;
    }
    const { modulePath, packages } = resolved;
    const names = compatibleNames(entry, packages, content, file);
    const claims = names.size > 1 ? alternatives : owners;
    for (const [name, sources] of names) {
      claims.set(name, claims.has(name) ? null : { modulePath, sources });
    }
  }
  // A definite owner (including a reserved name) overrides a build alternative.
  return new Map([...alternatives, ...owners]);
}

function parentModules(importPath: string, matched: string, modules: Map<string, string>) {
  return [...modules.keys()]
    .filter((name) => name.length < matched.length && importPath.startsWith(name + '/'))
    .sort((a, b) => b.length - a.length);
}

// Give each mutually exclusive declaration a distinct lookup. With incomplete
// evidence or overlapping builds the scoped graph query must decide ambiguity.
function providerGroups(sources: PackageSource[], name: string): string[][] {
  const files = sources.map(({ file }) => file);
  if (sources.length < 2 || sources.some(({ pkg }) => !pkg.declarations)) return [files];
  const matches = sources.filter(({ pkg }) => pkg.declarations?.has(name));
  if (!matches.length) return [files];
  for (const [i, { pkg }] of matches.entries()) {
    if (matches.slice(0, i).some((other) => !pkg.isAlternativeTo?.(other.pkg))) return [files];
  }
  return matches.map(({ file }) => [file]);
}

function* symbolProviders(
  refs: readonly { name: string }[],
  owners: Awaited<ReturnType<typeof importOwners>>,
  filePath: string,
): Generator<ImportedSymbol> {
  for (const { name } of refs) {
    const [pkg, symbolName] = name.split('.');
    const owner = owners.get(pkg);
    if (!owner) continue;
    for (const providerFiles of providerGroups(owner.sources, symbolName)) {
      yield { modulePath: owner.modulePath, providerFiles, symbolName, filePath };
    }
  }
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
  const releaseTrees = createTreeReleaser();

  for (const relFile of sourceFiles) {
    const content = await readSafeBounded(repoPath, relFile, getMaxFileSizeBytes());
    if (!content?.includes('import')) continue;
    await releaseTrees();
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
      for (const symbol of symbolProviders(refs, owners, relFile)) results.push(symbol);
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
      const key = `${mod.groupPath}→${providerMod.groupPath}::${qualifiedContract}\0${imp.providerFiles.join('\0')}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const link: GroupManifestLink = {
        from: providerMod.groupPath,
        to: mod.groupPath,
        type: 'custom',
        contract: qualifiedContract,
        role: 'provider' as ContractRole,
        ...(imp.providerFiles.length === 1 && { providerFile: imp.providerFiles[0] }),
        ...(imp.providerFiles.length > 1 && { providerFiles: imp.providerFiles }),
      };
      links.push(link);
    }
  }

  return { links, discoveredModules: modulesByGroupPath };
}
