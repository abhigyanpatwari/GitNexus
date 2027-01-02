import fs from 'node:fs/promises';
import path from 'node:path';
import type { SyntaxNode } from 'tree-sitter';
import type { WorkspaceModuleResolver } from '../../ingestion/languages/index.js';
import { decodeStringLiteral } from '../../ingestion/utils/ecmascript-literals.js';
import type { CypherExecutor } from '../contract-extractor.js';
import type { GroupManifestLink, ContractRole } from '../types.js';
import { findWorkspaceFiles } from './workspace-files.js';

import { readSafeBounded } from './fs-utils.js';
import { getMaxFileSizeBytes } from '../../ingestion/utils/max-file-size.js';
import { parseSourceSafe, ParseTimeoutError } from '../../tree-sitter/safe-parse.js';
import { logger } from '../../logger.js';

type ImportMode = 'import' | 'require' | 'types';

interface PackageMeta {
  name: string;
  groupPath: string;
  repoPath: string;
  entries: Record<ImportMode, string[]>;
  exports?: unknown;
  workspaceDeps: string[];
}

interface ImportedSymbol {
  packageName: string;
  symbolName: string;
  filePath: string;
}

async function parsePackageManifest(
  repoPath: string,
): Promise<Pick<PackageMeta, 'name' | 'entries' | 'exports' | 'workspaceDeps'> | null> {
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

  const isPath = (value: unknown): value is string => typeof value === 'string';
  const entries = {
    types: [pkg.types, pkg.typings, pkg.module, pkg.main].filter(isPath),
    import: [pkg.module, pkg.main].filter(isPath),
    require: [pkg.main].filter(isPath),
  };
  return { name, entries, exports: pkg.exports, workspaceDeps: [...new Set(deps)] };
}

async function parseModule(repo: string, file: string, source: string): Promise<SyntaxNode | null> {
  const { getProviderForFile } = await import('../../ingestion/languages/index.js');
  const { createParserForLanguage } = await import('../../tree-sitter/parser-loader.js');
  const provider = getProviderForFile(file);
  if (!provider) return null;
  const parser = await createParserForLanguage(provider.id, file);
  try {
    return parseSourceSafe(parser, source, undefined, undefined, file).rootNode;
  } catch (error) {
    if (!(error instanceof ParseTimeoutError)) throw error;
    logger.warn(
      { repo, file, budgetMs: error.budgetMs },
      'Skipping workspace module after parse timeout',
    );
    return null;
  }
}

// A condition object selects its first active key in manifest order. Array
// entries provide alternate source targets when build output is not indexed.
function exportTargets(value: unknown, mode: ImportMode): string[] {
  const targets: string[] = [];
  const pending = [value];
  const active = new Set(['default', 'node', mode]);
  if (mode === 'types') active.add('import');
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'string' && item.startsWith('./')) {
      targets.push(item.slice(2));
    } else if (Array.isArray(item)) {
      for (let i = item.length - 1; i >= 0; i--) pending.push(item[i]);
    } else if (item && typeof item === 'object') {
      const choice = Object.entries(item).find(([condition]) => active.has(condition));
      if (choice) pending.push(choice[1]);
    }
  }
  return targets;
}

function packageEntries(
  pkg: PackageMeta,
  modulePath: string,
  mode: ImportMode,
  resolver: WorkspaceModuleResolver,
): readonly string[] {
  const subpath = modulePath.slice(pkg.name.length + 1);
  if (pkg.exports == null) {
    return subpath ? [subpath, 'src/' + subpath] : [...pkg.entries[mode], 'index', 'src/index'];
  }
  // A declared exports map supersedes main and conventional index files.
  const entries = typeof pkg.exports === 'object' ? Object.entries(pkg.exports) : [];
  if (!entries.some(([key]) => key.startsWith('.'))) {
    return subpath ? [] : exportTargets(pkg.exports, mode);
  }
  const paths = new Map(entries.map(([key, target]) => [key, exportTargets(target, mode)]));
  return resolver.matchSubpathMap(paths, subpath ? './' + subpath : '.') ?? [];
}

interface ExportBinding {
  name: string;
  source?: string;
}

function declarationName(node: SyntaxNode, requested: string): string | null {
  const declaration = node.childForFieldName('declaration');
  const name = declaration?.childForFieldName('name')?.text;
  if (node.children.some((child) => child.type === 'default')) {
    if (requested !== 'default') return null;
    const value = node.childForFieldName('value');
    return name ?? (value?.type === 'identifier' ? value.text : null);
  }
  if (name === requested) return name;
  const declared = declaration?.namedChildren.some(
    (child) =>
      child.type === 'variable_declarator' && child.childForFieldName('name')?.text === requested,
  );
  return declared ? requested : null;
}

function localBinding(root: SyntaxNode, name: string): ExportBinding {
  for (const binding of moduleImports(root)) {
    if (binding.local === name) return { name: binding.name, source: binding.modulePath };
  }
  return { name };
}

function commonJsDefault(root: SyntaxNode): ExportBinding[] {
  const statements = root.namedChildren;
  for (let i = statements.length - 1; i >= 0; i--) {
    const node = statements[i];
    if (node.type !== 'expression_statement') continue;
    const assignment = node.firstNamedChild;
    if (assignment?.type !== 'assignment_expression') continue;
    const left = assignment.childForFieldName('left');
    if (
      left?.childForFieldName('object')?.text !== 'module' ||
      left.childForFieldName('property')?.text !== 'exports'
    )
      continue;
    const value = assignment.childForFieldName('right');
    if (value?.type === 'identifier') return [localBinding(root, value.text)];
    const name = value?.childForFieldName('name')?.text;
    return name ? [{ name }] : [];
  }
  return [];
}

function exportSpecifier(node: SyntaxNode, requested: string): string | undefined {
  const clause = node.namedChildren.find((child) => child.type === 'export_clause');
  const spec = clause?.namedChildren.find(
    (item) =>
      (item.childForFieldName('alias') ?? item.childForFieldName('name'))?.text === requested,
  );
  return spec?.childForFieldName('name')?.text;
}

function exportedDefault(root: SyntaxNode, requested: string): ExportBinding[] {
  const stars: ExportBinding[] = [];
  for (const node of root.namedChildren) {
    if (node.type !== 'export_statement') continue;
    const name = declarationName(node, requested) ?? exportSpecifier(node, requested);
    const from = node.childForFieldName('source');
    if (name && !from) return [localBinding(root, name)];
    const source = from && decodeStringLiteral(from.text);
    if (!source) continue;
    if (name) return [{ name, source }];
    // Star exports never include default, and an explicit export always wins.
    if (node.children.some((child) => child.type === '*')) {
      stars.push({ name: requested, source });
    }
  }
  return requested === 'default' ? commonJsDefault(root) : stars;
}

async function readExports(repo: string, file: string, name: string): Promise<ExportBinding[]> {
  const source = await readSafeBounded(repo, file, getMaxFileSizeBytes());
  const root = source && (await parseModule(repo, file, source));
  return root ? exportedDefault(root, name) : [];
}

function relativeExportFile(
  file: string,
  source: string,
  files: ReadonlySet<string>,
  resolver: WorkspaceModuleResolver,
): string | null {
  if (!source.startsWith('./') && !source.startsWith('../')) return null;
  return resolver.resolveFile(path.posix.join(path.posix.dirname(file), source), files);
}

function packageEntryFile(
  entries: readonly string[],
  files: ReadonlySet<string>,
  resolver: WorkspaceModuleResolver,
): string | null {
  for (const entry of entries) {
    const stem = entry.replace(/^\.\//, '');
    const file = resolver.resolveFile(stem, files);
    if (file) return file;
    // Build output may be ignored. Preserve the full declared path under src.
    if (!stem.startsWith('dist/')) continue;
    const source = resolver.resolveFile('src/' + stem.slice('dist/'.length), files);
    if (source) return source;
  }
  return null;
}

// Visit each (file, export) once, including cycles and converging star exports.
// Distinct declarations for the same star-exported name are ambiguous.
async function defaultExport(
  pkg: PackageMeta,
  entries: readonly string[],
  files: ReadonlySet<string>,
  resolver: WorkspaceModuleResolver,
): Promise<string | null> {
  const entry = packageEntryFile(entries, files, resolver);
  if (!entry) return null;
  const visited = new Set<string>();
  const pending = [{ file: entry, name: 'default' }];
  const declarations = new Map<string, string>();
  for (let item = pending.pop(); item; item = pending.pop()) {
    const { file, name } = item;
    const key = file + '\0' + name;
    if (visited.has(key)) continue;
    visited.add(key);
    for (const binding of await readExports(pkg.repoPath, file, name)) {
      if (!binding.source) {
        declarations.set(file + '\0' + binding.name, binding.name);
        continue;
      }
      const next = relativeExportFile(file, binding.source, files, resolver);
      if (next) pending.push({ file: next, name: binding.name });
    }
  }
  return declarations.size === 1 ? [...declarations.values()][0] : null;
}

interface ImportBinding {
  modulePath: string;
  name: string;
  local?: string;
  mode: ImportMode;
}

function importMode(node: SyntaxNode, fallback: ImportMode = 'import'): ImportMode {
  return node.children.some((child) => child.type === 'type') ? 'types' : fallback;
}

// Both ordinary and type-only imports have the same import clause. Take
// original names from specifiers, including `import { default as Local }`.
function* moduleImports(root: SyntaxNode): Generator<ImportBinding> {
  for (const statement of root.namedChildren) {
    if (statement.type !== 'import_statement') continue;
    const source = statement.childForFieldName('source');
    const modulePath = source && decodeStringLiteral(source.text);
    const clause = statement.namedChildren.find((child) => child.type === 'import_clause');
    if (!modulePath || !clause) continue;
    const mode = importMode(statement);
    const local = clause.namedChildren.find((child) => child.type === 'identifier');
    if (local) yield { modulePath, name: 'default', local: local.text, mode };
    for (const spec of clause.descendantsOfType('import_specifier')) {
      const name = spec.childForFieldName('name')?.text;
      if (name)
        yield {
          modulePath,
          name,
          local: spec.childForFieldName('alias')?.text ?? name,
          mode: importMode(spec, mode),
        };
    }
  }
}

function requiredModule(call: SyntaxNode | null): string | null {
  if (call?.type !== 'call_expression' || call.childForFieldName('function')?.text !== 'require')
    return null;
  const arg = call
    .childForFieldName('arguments')
    ?.namedChildren.find((child) => child.type !== 'comment');
  if (arg?.type !== 'string' && arg?.type !== 'template_string') return null;
  if (arg.namedChildren.some((part) => part.type === 'template_substitution')) return null;
  return decodeStringLiteral(arg.text);
}

function* requiredImports(root: SyntaxNode): Generator<ImportBinding> {
  for (const variable of root.descendantsOfType('variable_declarator')) {
    const pattern = variable.childForFieldName('name');
    if (pattern?.type !== 'object_pattern') continue;
    const modulePath = requiredModule(variable.childForFieldName('value'));
    if (!modulePath) continue;
    for (const item of pattern.namedChildren) {
      const name =
        item.type === 'shorthand_property_identifier_pattern'
          ? item.text
          : item.childForFieldName('key')?.text;
      if (name) yield { modulePath, name, mode: 'require' };
    }
  }
}

async function scanImports(
  repoPath: string,
  knownPackages: Set<string>,
  resolveImport: (
    name: string,
    binding: ImportBinding,
    resolver: WorkspaceModuleResolver,
  ) => Promise<string | null>,
): Promise<ImportedSymbol[]> {
  const results: ImportedSymbol[] = [];
  const { getWorkspaceModuleResolver } = await import('../../ingestion/languages/index.js');
  const sourceFiles = await findSourceFiles(repoPath);

  for (const relFile of sourceFiles) {
    const content = await readSafeBounded(repoPath, relFile, getMaxFileSizeBytes());
    if (!content || !/\b(?:import|require)\b/.test(content)) continue;
    const resolver = getWorkspaceModuleResolver(relFile);
    const root = await parseModule(repoPath, relFile, content);
    if (!root || !resolver) continue;
    for (const binding of [...moduleImports(root), ...requiredImports(root)]) {
      const packageName = resolvePackageName(binding.modulePath);
      if (!packageName || !knownPackages.has(packageName)) continue;
      const symbolName = await resolveImport(packageName, binding, resolver);
      if (symbolName && isExportedName(symbolName))
        results.push({ packageName, symbolName, filePath: relFile });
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

async function discoverPackages(repos: Record<string, string>, repoPaths: Map<string, string>) {
  const packagesByName = new Map<string, PackageMeta>();
  const packagesByGroupPath = new Map<string, PackageMeta>();

  for (const [groupPath] of Object.entries(repos)) {
    const repoPath = repoPaths.get(groupPath);
    if (!repoPath) continue;

    const manifest = await parsePackageManifest(repoPath);
    if (!manifest) continue;

    const meta: PackageMeta = { ...manifest, groupPath, repoPath };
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
  return { packagesByName, packagesByGroupPath };
}

export async function extractNodeWorkspaceLinks(
  repos: Record<string, string>,
  repoPaths: Map<string, string>,
  _dbExecutors?: Map<string, CypherExecutor>,
): Promise<NodeWorkspaceResult> {
  const { packagesByName, packagesByGroupPath } = await discoverPackages(repos, repoPaths);
  const links: GroupManifestLink[] = [];
  const seen = new Set<string>();

  const sources = new Map<string, ReadonlySet<string>>();
  const defaults = new Map<string, string | null>();
  const entriesByPath = new Map<string, readonly string[]>();
  const resolveImport = async (
    name: string,
    binding: ImportBinding,
    resolver: WorkspaceModuleResolver,
  ) => {
    const pkg = packagesByName.get(name);
    if (!pkg) return null;
    if (binding.name !== 'default' && pkg.exports == null) return binding.name;
    const key = binding.mode + ':' + binding.modulePath;
    let entries = entriesByPath.get(key);
    if (!entries) {
      entries = packageEntries(pkg, binding.modulePath, binding.mode, resolver);
      entriesByPath.set(key, entries);
    }
    if (!entries.length) return null;
    if (binding.name !== 'default') return binding.name;
    if (!defaults.has(key)) {
      let files = sources.get(name);
      if (!files) {
        files = new Set(await findSourceFiles(pkg.repoPath));
        sources.set(name, files);
      }
      defaults.set(key, await defaultExport(pkg, entries, files, resolver));
    }
    return defaults.get(key) ?? null;
  };

  for (const [, pkg] of packagesByGroupPath) {
    const groupPkgDeps = pkg.workspaceDeps.filter((d) => packagesByName.has(d));
    if (groupPkgDeps.length === 0) continue;

    const knownPackages = new Set(groupPkgDeps);
    const imports = await scanImports(pkg.repoPath, knownPackages, resolveImport);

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
