import fs from 'node:fs/promises';
import path from 'node:path';
import type { CypherExecutor } from '../contract-extractor.js';
import type { GroupManifestLink, ContractRole } from '../types.js';
import { shouldIgnorePath, loadIgnoreRules } from '../../../config/ignore-service.js';
import { inferGoPackageName } from '../../ingestion/languages/go/package-clause.js';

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

/**
 * The package names that the files in a folder declare. They can differ from the last part of the
 * import path: `github.com/org/lib/v2` is usually `lib`, and `github.com/org/go-models` can be
 * `models`. Mostly there is one name, but files for another system, generators and a `tools.go`
 * can have their own. All of them are returned, because build constraints are not evaluated.
 */
async function readPackageNames(dir: string): Promise<string[]> {
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch {
    return [];
  }
  const packageNames = new Set<string>();
  for (const file of files) {
    // The Go tool skips these files, and the files of a package named `documentation`
    if (!file.endsWith('.go') || file.endsWith('_test.go') || /^[._]/.test(file)) continue;
    const content = await fs.readFile(path.join(dir, file), 'utf-8').catch(() => '');
    const packageName = inferGoPackageName(content);
    if (packageName && packageName !== 'main' && packageName !== 'documentation') {
      packageNames.add(packageName);
    }
  }
  return [...packageNames];
}

/** `knownModules` maps the path of each module to the folder of its repository. */
async function scanGoImports(
  repoPath: string,
  knownModules: Map<string, string>,
): Promise<ImportedSymbol[]> {
  const results: ImportedSymbol[] = [];
  const packageNames = new Map<string, string[]>();
  const sourceFiles = await findGoFiles(repoPath);

  for (const relFile of sourceFiles) {
    const absPath = path.join(repoPath, relFile);
    let content: string;
    try {
      content = await fs.readFile(absPath, 'utf-8');
    } catch {
      continue;
    }

    const imports = extractImports(content);
    for (const goImport of imports) {
      const { importPath, alias } = goImport;
      const matchedModule = findMatchingModule(importPath, knownModules);
      if (!matchedModule) continue;

      let names = alias === undefined ? packageNames.get(importPath) : [alias];
      if (names === undefined) {
        const packageDir = path.join(
          knownModules.get(matchedModule) ?? '',
          importPath.slice(matchedModule.length),
        );
        names = await readPackageNames(packageDir);
        if (names.length === 0) names = [importPath.split('/').pop() ?? ''];
        packageNames.set(importPath, names);
      }

      // In one file a name belongs to one import, so a name of another import is not this package
      if (names.length > 1) {
        const otherNames = new Set(imports.filter((other) => other !== goImport).map(importName));
        names = names.filter((name) => !otherNames.has(name));
      }

      const symbols = extractUsedTypes(content, names);
      for (const sym of symbols) {
        results.push({ modulePath: matchedModule, symbolName: sym, filePath: relFile });
      }
    }
  }

  return results;
}

interface GoImport {
  importPath: string;
  /** The name in front of the path, for example `cfg` in `import cfg "org/config"`. */
  alias: string | undefined;
}

function extractImports(content: string): GoImport[] {
  const imports: GoImport[] = [];
  const spec = String.raw`(?:([\p{L}_.][\p{L}\p{Nd}_]*)\s+)?"([^"]+)"`;

  // Single: import "path" or import alias "path"
  for (const m of content.matchAll(new RegExp(`^import\\s+${spec}`, 'gmu'))) {
    imports.push({ alias: m[1], importPath: m[2] });
  }

  // Block: import ( ... )
  const blockImports = content.matchAll(/^import\s*\(\s*\n([\s\S]*?)\)/gm);
  for (const block of blockImports) {
    const lines = block[1].split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//')) continue;
      const match = trimmed.match(new RegExp(spec, 'u'));
      if (match) imports.push({ alias: match[1], importPath: match[2] });
    }
  }

  // `import _ "path"` and `import . "path"` give no name to search for
  return imports.filter(({ alias }) => alias !== '_' && alias !== '.');
}

/** The name an import most likely has in its file: `lib` for `org/lib/v2`. */
function importName({ importPath, alias }: GoImport): string | undefined {
  return (
    alias ??
    importPath
      .replace(/\/v\d+$/, '')
      .split('/')
      .pop()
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

function extractUsedTypes(content: string, packageNames: string[]): string[] {
  const names = packageNames.filter(Boolean).map(escapeRegex);
  if (names.length === 0) return [];

  // Match pkg.TypeName where TypeName is exported. `\b` only knows ASCII letters.
  const typeRegex = new RegExp(
    `(?<![\\p{L}\\p{Nd}_])(?:${names.join('|')})\\.(\\p{Lu}[\\p{L}\\p{Nd}_]*)`,
    'gu',
  );
  const types = new Set<string>();
  let match;
  while ((match = typeRegex.exec(content)) !== null) {
    types.add(match[1]);
  }
  return [...types];
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function findGoFiles(repoPath: string): Promise<string[]> {
  const results: string[] = [];
  const ig = await loadIgnoreRules(repoPath);

  async function walk(dir: string, rel: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (shouldIgnorePath(childRel)) continue;
        if (ig && ig.ignores(childRel + '/')) continue;
        await walk(path.join(dir, entry.name), childRel);
      } else if (entry.name.endsWith('.go') && !entry.name.endsWith('_test.go')) {
        if (shouldIgnorePath(childRel)) continue;
        if (ig && ig.ignores(childRel)) continue;
        results.push(childRel);
      }
    }
  }

  await walk(repoPath, '');
  return results;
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

  for (const [, mod] of modulesByGroupPath) {
    const groupModDeps = mod.requires.filter((r) => modulesByPath.has(r));
    if (groupModDeps.length === 0) continue;

    const knownModules = new Map<string, string>();
    for (const dep of groupModDeps) {
      knownModules.set(dep, modulesByPath.get(dep)?.repoPath ?? '');
    }

    const imports = await scanGoImports(mod.repoPath, knownModules);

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
