import fs from 'node:fs/promises';
import path from 'node:path';
import type { CypherExecutor } from '../contract-extractor.js';
import type { GroupManifestLink, ContractRole } from '../types.js';
import { findWorkspaceFiles } from './workspace-files.js';

import { readSafeBounded } from './fs-utils.js';
import { getMaxFileSizeBytes } from '../../ingestion/utils/max-file-size.js';
import { parseSourceSafe, ParseTimeoutError } from '../../tree-sitter/safe-parse.js';
import { logger } from '../../logger.js';
interface PackageMeta {
  name: string;
  groupPath: string;
  repoPath: string;
  entries: string[];
  workspaceDeps: string[];
}

interface ImportedSymbol {
  packageName: string;
  symbolName: string;
  filePath: string;
}

async function parsePackageManifest(
  repoPath: string,
): Promise<Pick<PackageMeta, 'name' | 'entries' | 'workspaceDeps'> | null> {
  const pkgPath = path.join(repoPath, 'package.json');
  let content: string;
  try {
    content = await fs.readFile(pkgPath, 'utf-8');
  } catch {
    return null;
  }

  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(content);
  } catch {
    return null;
  }

  const name = typeof pkg.name === 'string' ? pkg.name : '';
  if (!name) return null;

  const deps: string[] = [];
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const section = pkg[field];
    if (section && typeof section === 'object') {
      deps.push(...Object.keys(section as Record<string, unknown>));
    }
  }

  const entries = [pkg.types, pkg.typings, pkg.module, pkg.main].filter(
    (value): value is string => typeof value === 'string',
  );
  return { name, entries, workspaceDeps: [...new Set(deps)] };
}

// A local default binding can be renamed freely. Resolve the declaration
// from the package entry point, never from a same-named, unrelated export.
async function defaultExport(pkg: PackageMeta, modulePath: string): Promise<string | null> {
  const subpath = modulePath.slice(pkg.name.length + 1);
  const files = await findSourceFiles(pkg.repoPath);
  const entries = subpath
    ? [subpath, 'src/' + subpath, subpath + '/index', 'src/' + subpath + '/index']
    : [...pkg.entries, 'index', 'src/index'];
  const file = entries
    .map((entry) => {
      const rel = entry.replace(/^\.\//, '');
      return (
        files.find((f) => f === rel) ??
        files.find((f) => f.slice(0, -path.extname(f).length) === rel)
      );
    })
    .find(Boolean);
  if (!file) return null;
  const source = await readSafeBounded(pkg.repoPath, file, getMaxFileSizeBytes());
  if (!source) return null;
  const { getProviderForFile } = await import('../../ingestion/languages/index.js');
  const { createParserForLanguage } = await import('../../tree-sitter/parser-loader.js');
  const provider = getProviderForFile(file);
  if (!provider) return null;
  const parser = await createParserForLanguage(provider.id, file);
  try {
    const root = parseSourceSafe(parser, source, undefined, undefined, file).rootNode;
    for (const node of root.namedChildren) {
      if (node.type !== 'export_statement') continue;
      if (node.children.some((child) => child.type === 'default')) {
        const value = node.childForFieldName('value');
        return (
          node.childForFieldName('declaration')?.childForFieldName('name')?.text ??
          (value?.type === 'identifier' ? value.text : null)
        );
      }
      for (const spec of node.descendantsOfType('export_specifier')) {
        if (spec.childForFieldName('alias')?.text === 'default')
          return spec.childForFieldName('name')?.text ?? null;
      }
    }
    return null;
  } catch (error) {
    if (error instanceof ParseTimeoutError) return null;
    throw error;
  }
}

async function scanImports(
  repoPath: string,
  knownPackages: Set<string>,
  resolveDefault: (name: string, module: string) => Promise<string | null>,
): Promise<ImportedSymbol[]> {
  const results: ImportedSymbol[] = [];
  const sourceFiles = await findSourceFiles(repoPath);

  for (const relFile of sourceFiles) {
    const absPath = path.join(repoPath, relFile);
    let content: string;
    try {
      content = await fs.readFile(absPath, 'utf-8');
    } catch {
      continue;
    }

    // ES import: import { Foo, Bar } from '<pkg>'
    // Also: import { Foo as Baz } from '<pkg>'
    // Also: import type { Foo } from '<pkg>'
    const esImportRegex =
      /^\s*import\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/gm;
    let match;
    while ((match = esImportRegex.exec(content)) !== null) {
      const importClause = match[1];
      const modulePath = match[2];
      const pkgName = resolvePackageName(modulePath);
      if (!pkgName || !knownPackages.has(pkgName)) continue;

      const symbols = parseImportClause(importClause);
      for (const sym of symbols) {
        if (isExportedName(sym)) {
          results.push({ packageName: pkgName, symbolName: sym, filePath: relFile });
        }
      }
    }

    // ES import default: import Foo from '<pkg>'
    const defaultImportRegex =
      /^\s*import\s+(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+\w+))?\s+from\s+['"]([^'"]+)['"]/gm;
    while ((match = defaultImportRegex.exec(content)) !== null) {
      const modulePath = match[2];
      const pkgName = resolvePackageName(modulePath);
      if (!pkgName || !knownPackages.has(pkgName)) continue;
      const symbolName = await resolveDefault(pkgName, modulePath);
      if (symbolName && isExportedName(symbolName)) {
        results.push({ packageName: pkgName, symbolName, filePath: relFile });
      }
    }

    // CommonJS: const { Foo, Bar } = require('<pkg>')
    const cjsRegex = /(?:const|let|var)\s+\{([^}]+)\}\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;
    while ((match = cjsRegex.exec(content)) !== null) {
      const importClause = match[1];
      const modulePath = match[2];
      const pkgName = resolvePackageName(modulePath);
      if (!pkgName || !knownPackages.has(pkgName)) continue;

      const symbols = parseImportClause(importClause);
      for (const sym of symbols) {
        if (isExportedName(sym)) {
          results.push({ packageName: pkgName, symbolName: sym, filePath: relFile });
        }
      }
    }
  }

  return results;
}

function resolvePackageName(modulePath: string): string | null {
  if (modulePath.startsWith('.') || modulePath.startsWith('/')) return null;
  // Scoped: @scope/pkg or @scope/pkg/sub
  if (modulePath.startsWith('@')) {
    const parts = modulePath.split('/');
    if (parts.length >= 2) return `${parts[0]}/${parts[1]}`;
    return null;
  }
  // Unscoped: pkg or pkg/sub
  return modulePath.split('/')[0];
}

function parseImportClause(clause: string): string[] {
  return clause
    .split(',')
    .map((s) => {
      // `import { type Foo }` — drop the inline type modifier
      const trimmed = s.trim().replace(/^type\s+/, '');
      // Handle `Foo as Bar` — use the original export name
      const asMatch = trimmed.match(/^(\S+)\s+as\s+/);
      return asMatch ? asMatch[1] : trimmed;
    })
    .filter(Boolean);
}

function isExportedName(name: string): boolean {
  return /^[A-Z][A-Za-z0-9]*$/.test(name);
}

function findSourceFiles(repoPath: string): Promise<string[]> {
  const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
  return findWorkspaceFiles(repoPath, (name) => EXTENSIONS.has(path.extname(name)));
}

export interface NodeWorkspaceResult {
  links: GroupManifestLink[];
  discoveredPackages: Map<string, PackageMeta>;
}

export async function extractNodeWorkspaceLinks(
  repos: Record<string, string>,
  repoPaths: Map<string, string>,
  _dbExecutors?: Map<string, CypherExecutor>,
): Promise<NodeWorkspaceResult> {
  const packagesByName = new Map<string, PackageMeta>();
  const packagesByGroupPath = new Map<string, PackageMeta>();

  for (const [groupPath] of Object.entries(repos)) {
    const repoPath = repoPaths.get(groupPath);
    if (!repoPath) continue;

    const manifest = await parsePackageManifest(repoPath);
    if (!manifest) continue;

    const meta: PackageMeta = {
      name: manifest.name,
      entries: manifest.entries,
      groupPath,
      repoPath,
      workspaceDeps: manifest.workspaceDeps,
    };
    const existing = packagesByName.get(manifest.name);
    if (existing) {
      logger.warn(
        `[node-workspace-extractor] duplicate package name "${manifest.name}" in "${groupPath}" and "${existing.groupPath}" — skipping "${groupPath}"`,
      );
      continue;
    }
    packagesByName.set(manifest.name, meta);
    packagesByGroupPath.set(groupPath, meta);
  }

  const links: GroupManifestLink[] = [];
  const seen = new Set<string>();

  const defaults = new Map<string, string | null>();
  const resolveDefault = async (name: string, module: string) => {
    const pkg = packagesByName.get(name);
    if (pkg && !defaults.has(module)) defaults.set(module, await defaultExport(pkg, module));
    return defaults.get(module) ?? null;
  };

  for (const [, pkg] of packagesByGroupPath) {
    const groupPkgDeps = pkg.workspaceDeps.filter((d) => packagesByName.has(d));
    if (groupPkgDeps.length === 0) continue;

    const knownPackages = new Set(groupPkgDeps);
    const imports = await scanImports(pkg.repoPath, knownPackages, resolveDefault);

    for (const imp of imports) {
      const providerPkg = packagesByName.get(imp.packageName);
      if (!providerPkg) continue;

      const qualifiedContract = `${imp.packageName}::${imp.symbolName}`;
      const key = `${pkg.groupPath}→${providerPkg.groupPath}::${qualifiedContract}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const link: GroupManifestLink = {
        from: providerPkg.groupPath,
        to: pkg.groupPath,
        type: 'custom',
        contract: qualifiedContract,
        role: 'provider' as ContractRole,
      };
      links.push(link);
    }
  }

  return { links, discoveredPackages: packagesByGroupPath };
}
