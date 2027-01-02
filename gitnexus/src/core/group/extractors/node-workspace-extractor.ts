import fs from 'node:fs/promises';
import path from 'node:path';
import type Parser from 'tree-sitter';
import type { SyntaxNode } from 'tree-sitter';
import { createTreeReleaser } from '../../tree-sitter/native-tree-release.js';
import { findImplementationSibling } from '../../ingestion/filesystem-walker.js';
import {
  FUNCTION_NODE_TYPES,
  outerParenthesizedExpression,
} from '../../ingestion/utils/ast-helpers.js';
import type { WorkspaceModuleResolver } from '../../ingestion/languages/index.js';
import {
  decodeIdentifierEscapes,
  decodeStringLiteral,
  prototypePropertyKey,
} from '../../ingestion/utils/ecmascript-literals.js';
import {
  bindingOwner,
  bindingScope,
  bindsName,
  isAssignment,
  nearestBinding,
  staticString,
} from './ecmascript-bindings.js';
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

interface ResolvedExport {
  symbolName: string;
  providerFile?: string;
}

interface ImportedSymbol extends ResolvedExport {
  packageName: string;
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

interface ModuleScan {
  parsers: Map<string, Parser>;
  releaseTrees: ReturnType<typeof createTreeReleaser>;
  exports: Map<string, ModuleExports>;
}

async function parseModule(
  scan: ModuleScan,
  repo: string,
  file: string,
  source: string,
): Promise<SyntaxNode | null> {
  const { getProviderForFile } = await import('../../ingestion/languages/index.js');
  const { createParserForLanguage } = await import('../../tree-sitter/parser-loader.js');
  const provider = getProviderForFile(file);
  if (!provider) return null;
  await scan.releaseTrees();
  const key = path.extname(file);
  let parser = scan.parsers.get(key);
  if (!parser) {
    parser = await createParserForLanguage(provider.id, file);
    scan.parsers.set(key, parser);
  }
  try {
    return parseSourceSafe(parser, source, undefined, undefined, file).rootNode;
  } catch (error) {
    if (!(error instanceof ParseTimeoutError)) throw error;
    scan.parsers.delete(key);
    logger.warn(
      { repo, file, budgetMs: error.budgetMs },
      'Skipping workspace module after parse timeout',
    );
    return null;
  }
}

type PendingExport = { item: unknown; before?: number };

function queueExportAlternatives(
  item: object,
  pending: PendingExport[],
  active: ReadonlySet<string>,
  resolved: number,
) {
  // Push in reverse so the next pop reads the first manifest entry.
  if (Array.isArray(item)) {
    // Arrays can provide multiple alternatives for unindexed build output.
    for (let i = item.length - 1; i >= 0; i--) pending.push({ item: item[i] });
    return;
  }
  for (const [condition, target] of Object.entries(item).reverse()) {
    if (active.has(condition)) pending.push({ item: target, before: resolved });
  }
}

// Conditions are tried in manifest order until one resolves, including null.
// An unmatched nested object lets its parent try the next active condition.
function exportTargets(value: unknown, mode: ImportMode): string[] {
  const targets: string[] = [];
  const pending: PendingExport[] = [{ item: value }];
  const active = new Set(['default', 'node', mode]);
  if (mode === 'types') active.add('import');
  let resolved = 0;
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { item, before } = next;
    if (before !== undefined && before !== resolved) continue;
    if (item === null || typeof item === 'string') {
      resolved++;
      if (typeof item === 'string' && item.startsWith('./')) targets.push(item.slice(2));
    } else if (typeof item === 'object') {
      queueExportAlternatives(item, pending, active, resolved);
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
  mode?: ImportMode;
  wholeModule?: boolean;
  namespace?: boolean;
}

interface ModuleExports {
  named: Map<string, ExportBinding>;
  stars: string[];
  commonJs: ExportBinding[];
}

type LocalBinding = ExportBinding & { declaredAt?: number };

function commonJsValue(
  value: SyntaxNode | null,
  locals: ReadonlyMap<string, LocalBinding>,
  shadowsRequire: (node: SyntaxNode) => boolean,
): ExportBinding[] {
  if (!value) return [];
  if (value.type === 'identifier' || value.type === 'shorthand_property_identifier') {
    const local = locals.get(value.text);
    // A CommonJS assignment reads its right-hand side immediately.
    if (local?.declaredAt !== undefined && local.declaredAt >= value.startIndex) return [];
    return [local ?? { name: value.text }];
  }
  const member = value.type === 'member_expression';
  const source = requiredModule(member ? value.childForFieldName('object') : value);
  if (source) {
    if (shadowsRequire(value)) return [];
    const property = value.childForFieldName('property');
    if (property) return [{ name: prototypePropertyKey(property.text), source, mode: 'require' }];
    return [{ name: 'default', source, mode: 'require', wholeModule: true }];
  }
  const name = value.childForFieldName('name')?.text;
  return name ? [{ name }] : [];
}

function recordCommonJsProperty(
  named: Map<string, ExportBinding>,
  name: string,
  [binding]: ExportBinding[],
) {
  if (binding) named.set(name, binding);
  else named.delete(name);
}

function commonJsProperties(
  object: SyntaxNode,
  named: Map<string, ExportBinding>,
  read: (value: SyntaxNode | null) => ExportBinding[],
) {
  for (const item of object.namedChildren) {
    const shorthand = item.type === 'shorthand_property_identifier';
    const key = shorthand ? item : item.childForFieldName('key');
    if (!key) {
      if (item.type === 'spread_element') named.clear();
      continue;
    }
    const name =
      key.type === 'computed_property_name'
        ? staticString(key.firstNamedChild)
        : prototypePropertyKey(key.text);
    if (name === null) {
      named.clear();
      continue;
    }
    recordCommonJsProperty(named, name, read(shorthand ? item : item.childForFieldName('value')));
  }
}

function recordCommonJsExports(
  root: SyntaxNode,
  table: ModuleExports,
  locals: ReadonlyMap<string, LocalBinding>,
) {
  let scopes: ReturnType<typeof localRequireScopes> | undefined;
  const shadows = (node: SyntaxNode) => {
    scopes ??= localRequireScopes(root);
    return scopes.shadows(node);
  };
  const read = (value: SyntaxNode | null) => commonJsValue(value, locals, shadows);
  let attached = true;
  for (const node of root.namedChildren) {
    if (node.type !== 'expression_statement') continue;
    const assignment = node.firstNamedChild;
    if (assignment?.type !== 'assignment_expression') continue;
    const left = assignment.childForFieldName('left');
    const target = left?.childForFieldName('object')?.text;
    const name = left?.childForFieldName('property')?.text;
    const value = assignment.childForFieldName('right');
    if (target === 'module' && name === 'exports') {
      // Replacing the object also detaches the original exports alias.
      attached = false;
      table.named.clear();
      table.commonJs = read(value);
      if (value?.type === 'object') commonJsProperties(value, table.named, read);
    } else if (name && (target === 'module.exports' || (attached && target === 'exports'))) {
      recordCommonJsProperty(table.named, name, read(value));
    }
  }
}

function recordDeclaration(declaration: SyntaxNode, named: Map<string, ExportBinding>) {
  const declaredName = declaration.childForFieldName('name')?.text;
  if (declaredName) named.set(declaredName, { name: declaredName });
  for (const child of declaration.namedChildren) {
    if (child.type !== 'variable_declarator') continue;
    const name = child.childForFieldName('name')?.text;
    if (name) named.set(name, { name });
  }
}

function recordReExports(
  node: SyntaxNode,
  table: ModuleExports,
  locals: ReadonlyMap<string, ExportBinding>,
) {
  const from = node.childForFieldName('source');
  const source = from && decodeStringLiteral(from.text);
  const namespace = node.namedChildren.find((child) => child.type === 'namespace_export');
  const aliasNode = namespace?.lastNamedChild;
  if (source && aliasNode) {
    const name = aliasNode.type === 'string' ? decodeStringLiteral(aliasNode.text) : aliasNode.text;
    if (name) table.named.set(name, { name, source, namespace: true });
    return;
  }
  if (source && node.children.some((child) => child.type === '*')) table.stars.push(source);
  const clause = node.namedChildren.find((child) => child.type === 'export_clause');
  for (const spec of clause?.namedChildren ?? []) {
    const name = spec.childForFieldName('name')?.text;
    if (!name) continue;
    const alias = spec.childForFieldName('alias')?.text ?? name;
    table.named.set(alias, source ? { name, source } : (locals.get(name) ?? { name }));
  }
}

function exportDefaultName(node: SyntaxNode, assignment: boolean) {
  const declared = node.childForFieldName('declaration')?.childForFieldName('name');
  if (declared) return declared.text;
  const value = assignment ? node.firstNamedChild : node.childForFieldName('value');
  return value?.type === 'identifier' ? value.text : null;
}

function localBindings(root: SyntaxNode) {
  const locals = new Map<string, LocalBinding>();
  for (const { local, name, modulePath } of moduleImports(root)) {
    if (local) locals.set(local, { name, source: modulePath });
  }
  // Only immutable, module-level aliases can be followed without tracking reassignment.
  const constants = root.namedChildren
    .filter((node) => node.firstChild?.type === 'const')
    .flatMap((node) => node.namedChildren);
  for (const { local, name, modulePath, mode, wholeModule, declaredAt } of requiredImports(
    root,
    constants,
  )) {
    if (local) locals.set(local, { name, source: modulePath, mode, wholeModule, declaredAt });
  }
  return locals;
}

// Retain plain export facts, never native trees, across lookups of different
// names and import modes through the same barrel.
function collectExports(root: SyntaxNode): ModuleExports {
  const locals = localBindings(root);
  const table: ModuleExports = {
    named: new Map(),
    stars: [],
    commonJs: [],
  };
  recordCommonJsExports(root, table, locals);
  for (const node of root.namedChildren) {
    if (node.type !== 'export_statement') continue;
    const declaration = node.childForFieldName('declaration');
    const assignment = node.children.some((child) => child.type === '=');
    if (assignment || node.children.some((child) => child.type === 'default')) {
      const name = exportDefaultName(node, assignment);
      if (!name) continue;
      const binding = locals.get(name) ?? { name };
      if (assignment) table.commonJs = [binding];
      else table.named.set('default', binding);
    } else if (declaration) {
      recordDeclaration(declaration, table.named);
    } else {
      recordReExports(node, table, locals);
    }
  }
  return table;
}

async function readExports(
  scan: ModuleScan,
  repo: string,
  file: string,
  name: string,
  mode: ImportMode,
  wholeModule = false,
): Promise<ExportBinding[]> {
  const key = path.join(repo, file);
  let table = scan.exports.get(key);
  if (!table) {
    const source = await readSafeBounded(repo, file, getMaxFileSizeBytes());
    const root = source && (await parseModule(scan, repo, file, source));
    table = root ? collectExports(root) : { named: new Map(), stars: [], commonJs: [] };
    scan.exports.set(key, table);
  }
  if (wholeModule) return table.commonJs;
  const direct = table.named.get(name);
  if (direct) return [direct];
  // Star exports exclude default. Destructuring require() reads a property.
  if (name === 'default') return mode === 'require' ? [] : table.commonJs;
  // A whole-object forward also exposes the named properties of the target.
  const forwarded = table.commonJs[0];
  if (forwarded?.wholeModule) return [{ name, source: forwarded.source, mode: 'require' }];
  return table.stars.map((source) => ({ name, source }));
}

async function resolveDefaultFile(
  stem: string,
  files: PackageFiles,
  resolver: WorkspaceModuleResolver,
  commonJs: boolean,
): Promise<string | null> {
  if (commonJs && resolver.resolveRequire) {
    const directory = stem.endsWith('/') ? stem.slice(0, -1) : stem;
    return resolver.resolveRequire(stem, files.sources, await files.directoryMain(directory));
  }
  return resolver.resolveFile(stem, files.sources);
}

async function relativeExportFile(
  file: string,
  source: string,
  files: PackageFiles,
  resolver: WorkspaceModuleResolver,
  commonJs: boolean,
): Promise<string | null> {
  if (!source.startsWith('./') && !source.startsWith('../')) return null;
  const stem = path.posix.join(path.posix.dirname(file), source);
  return resolveDefaultFile(stem, files, resolver, commonJs);
}

async function packageEntryFile(
  entries: readonly string[],
  files: PackageFiles,
  resolver: WorkspaceModuleResolver,
  commonJs: boolean,
): Promise<string | null> {
  for (const entry of entries) {
    const stem = entry.replace(/^\.\//, '');
    const file = await resolveDefaultFile(stem, files, resolver, commonJs);
    if (file) return file;
    // Build output may be ignored. Preserve the full declared path under src.
    const src = stem.replace(/^(?:dist|build|out|output)\//, 'src/');
    if (src === stem) continue;
    const source = await resolveDefaultFile(src, files, resolver, commonJs);
    if (source) return source;
    const declarationSource = src.replace(/\.d\.([cm]?ts)$/, '.$1');
    if (declarationSource !== src) {
      const original = resolver.resolveFile(declarationSource, files.sources);
      if (original) return original;
    }
  }
  return null;
}

// A whole-module require and a property named 'default' are different lookups.
function exportLookupKey(moduleKey: string, binding: ExportBinding) {
  return moduleKey + '\0' + (binding.wholeModule ? '' : binding.name);
}

// Visit each (file, export) once, including cycles and converging star exports.
// Distinct declarations for the same star-exported name are ambiguous.
async function defaultExport(
  scan: ModuleScan,
  pkg: PackageMeta,
  entries: readonly string[],
  files: PackageFiles,
  resolver: WorkspaceModuleResolver,
  binding: ImportBinding,
): Promise<ResolvedExport | null> {
  let fallback = binding.name === 'default' ? null : { symbolName: binding.name };
  const entry = await packageEntryFile(entries, files, resolver, binding.mode === 'require');
  if (!entry) return fallback;
  const visited = new Set<string>();
  const pending = [
    { file: entry, name: binding.name, wholeModule: binding.wholeModule, mode: binding.mode },
  ];
  const followExport = async (file: string, source: string, exported: ExportBinding) => {
    // A forwarding source rules out a repository-wide name guess even if
    // that source is outside this package.
    fallback = null;
    const mode = exported.mode ?? binding.mode;
    const next = await relativeExportFile(
      file,
      source,
      files,
      resolver,
      exported.mode === 'require',
    );
    if (next)
      pending.push({ file: next, name: exported.name, wholeModule: exported.wholeModule, mode });
  };
  const declarations = new Map<string, ResolvedExport>();
  for (let item = pending.pop(); item; item = pending.pop()) {
    const { name, wholeModule, mode } = item;
    const file = findImplementationSibling(item.file, files.sources) ?? item.file;
    const key = exportLookupKey(file, item);
    if (visited.has(key)) continue;
    visited.add(key);
    for (const exported of await readExports(scan, pkg.repoPath, file, name, mode, wholeModule)) {
      if (exported.namespace) return null;
      if (!exported.source) {
        declarations.set(file + '\0' + exported.name, {
          symbolName: exported.name,
          providerFile: file,
        });
        continue;
      }
      await followExport(file, exported.source, exported);
    }
  }
  if (declarations.size > 1) return null;
  return declarations.values().next().value ?? fallback;
}

interface ImportBinding {
  modulePath: string;
  name: string;
  local?: string;
  mode: ImportMode;
  wholeModule?: boolean;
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
  return staticString(arg);
}

function requiredPropertyName(item: SyntaxNode) {
  return item.type === 'shorthand_property_identifier_pattern'
    ? item.text
    : item.childForFieldName('key')?.text;
}

// A deferred write affects subsequent reads in that function and its closures.
// Only a direct invocation also runs the write in the enclosing context.
function recordRequireWrite(write: SyntaxNode, first: Map<number, number>) {
  let at =
    write.type === 'for_in_statement'
      ? (write.childForFieldName('body')?.startIndex ?? write.endIndex)
      : write.endIndex;
  for (let scope = write.parent; scope; scope = scope.parent) {
    if (scope.parent && !FUNCTION_NODE_TYPES.has(scope.type) && scope.type !== 'generator_function')
      continue;
    first.set(scope.id, Math.min(first.get(scope.id) ?? Infinity, at));
    if (scope.type !== 'function_expression' && scope.type !== 'arrow_function') return;
    const callee = outerParenthesizedExpression(scope);
    const call = callee.parent;
    if (call?.type !== 'call_expression' || call.childForFieldName('function')?.id !== callee.id)
      return;
    at = call.endIndex;
  }
}

function localRequireScopes(root: SyntaxNode) {
  const scopes = new Set<number>();
  const writes: SyntaxNode[] = [];
  for (const node of root.descendantsOfType([
    'identifier',
    'shorthand_property_identifier_pattern',
    'type_identifier',
  ])) {
    if (decodeIdentifierEscapes(node.text) !== 'require' || !bindsName(node)) continue;
    const owner = bindingOwner(node);
    if (isAssignment(owner)) writes.push(owner);
    else scopes.add(bindingScope(owner).id);
  }
  const first = new Map<number, number>();
  for (const write of writes) {
    if (nearestBinding(write, scopes) === undefined) recordRequireWrite(write, first);
  }
  return {
    shadows(node: SyntaxNode) {
      for (let scope = node.parent; scope; scope = scope.parent) {
        if (scopes.has(scope.id) || node.startIndex >= (first.get(scope.id) ?? Infinity))
          return true;
      }
      return false;
    },
  };
}

function* requiredImports(
  root: SyntaxNode,
  variables = root.descendantsOfType('variable_declarator'),
): Generator<ImportBinding & { declaredAt: number }> {
  let scopes: ReturnType<typeof localRequireScopes> | undefined;
  for (const variable of variables) {
    const pattern = variable.childForFieldName('name');
    if (pattern?.type !== 'object_pattern' && pattern?.type !== 'identifier') continue;
    const modulePath = requiredModule(variable.childForFieldName('value'));
    if (!modulePath) continue;
    scopes ??= localRequireScopes(root);
    if (scopes.shadows(variable)) continue;
    const declaredAt = variable.startIndex;
    if (pattern.type === 'identifier') {
      yield {
        modulePath,
        name: 'default',
        local: pattern.text,
        mode: 'require',
        wholeModule: true,
        declaredAt,
      };
      continue;
    }
    for (const item of pattern.namedChildren) {
      const name = requiredPropertyName(item);
      if (!name) continue;
      const local = item.childForFieldName('value')?.text ?? name;
      yield { modulePath, name, local, mode: 'require', declaredAt };
    }
  }
}

async function scanImports(
  scan: ModuleScan,
  repoPath: string,
  knownPackages: Set<string>,
  resolveImport: (
    name: string,
    binding: ImportBinding,
    resolver: WorkspaceModuleResolver,
  ) => Promise<ResolvedExport | null>,
): Promise<ImportedSymbol[]> {
  const results: ImportedSymbol[] = [];
  const { getWorkspaceModuleResolver } = await import('../../ingestion/languages/index.js');
  const sourceFiles = await findSourceFiles(repoPath);

  for (const relFile of sourceFiles) {
    const content = await readSafeBounded(repoPath, relFile, getMaxFileSizeBytes());
    if (!content || !/\b(?:import|require)\b/.test(content)) continue;
    const resolver = getWorkspaceModuleResolver(relFile);
    const root = await parseModule(scan, repoPath, relFile, content);
    if (!root || !resolver) continue;
    for (const binding of [...moduleImports(root), ...requiredImports(root)]) {
      const packageName = resolvePackageName(binding.modulePath);
      if (!packageName || !knownPackages.has(packageName)) continue;
      const symbol = await resolveImport(packageName, binding, resolver);
      if (symbol && isExportedName(binding.name === 'default' ? symbol.symbolName : binding.name))
        results.push({ packageName, ...symbol });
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

function findSourceFiles(repoPath: string, includeManifests = false): Promise<string[]> {
  const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
  return findWorkspaceFiles(
    repoPath,
    (name) => EXTENSIONS.has(path.extname(name)) || (includeManifests && name === 'package.json'),
  );
}

interface PackageFiles {
  sources: ReadonlySet<string>;
  directoryMain(stem: string): Promise<string | undefined>;
}

async function directoryEntry(repoPath: string, stem: string): Promise<string | undefined> {
  const file = path.posix.join(stem, 'package.json');
  const content = await readSafeBounded(repoPath, file, getMaxFileSizeBytes());
  if (!content) return;
  try {
    const main = JSON.parse(content)?.main;
    if (typeof main === 'string' && main && !path.posix.isAbsolute(main)) {
      const entry = path.posix.join(stem, main);
      return entry.endsWith('/') ? entry.slice(0, -1) : entry;
    }
  } catch {
    return;
  }
}

async function packageFiles(repoPath: string): Promise<PackageFiles> {
  const sources = new Set<string>();
  const manifests = new Set<string>();
  for (const file of await findSourceFiles(repoPath, true)) {
    if (path.posix.basename(file) === 'package.json') manifests.add(path.posix.dirname(file));
    else sources.add(file);
  }
  // Only read a selected directory's manifest when a require reaches it.
  const mains = new Map<string, string | undefined>();
  return {
    sources,
    async directoryMain(stem) {
      if (!manifests.has(stem)) return;
      if (!mains.has(stem)) mains.set(stem, await directoryEntry(repoPath, stem));
      return mains.get(stem);
    },
  };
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

  const sources = new Map<string, PackageFiles>();
  const scan: ModuleScan = {
    parsers: new Map(),
    releaseTrees: createTreeReleaser(),
    exports: new Map(),
  };
  // The same specifier can select a different file for each importing provider.
  const byResolver = new Map<
    WorkspaceModuleResolver,
    {
      defaults: Map<string, ResolvedExport | null>;
      entriesByPath: Map<string, readonly string[]>;
    }
  >();
  const resolveImport = async (
    name: string,
    binding: ImportBinding,
    resolver: WorkspaceModuleResolver,
  ) => {
    const pkg = packagesByName.get(name);
    if (!pkg) return null;
    let cache = byResolver.get(resolver);
    if (!cache) {
      cache = { defaults: new Map(), entriesByPath: new Map() };
      byResolver.set(resolver, cache);
    }
    const { defaults, entriesByPath } = cache;
    const key = binding.mode + ':' + binding.modulePath;
    let entries = entriesByPath.get(key);
    if (!entries) {
      entries = packageEntries(pkg, binding.modulePath, binding.mode, resolver);
      entriesByPath.set(key, entries);
    }
    if (!entries.length) return null;
    const lookup = exportLookupKey(key, binding);
    if (!defaults.has(lookup)) {
      let files = sources.get(name);
      if (!files) {
        files = await packageFiles(pkg.repoPath);
        sources.set(name, files);
      }
      defaults.set(lookup, await defaultExport(scan, pkg, entries, files, resolver, binding));
    }
    return defaults.get(lookup) ?? null;
  };

  for (const [, pkg] of packagesByGroupPath) {
    const groupPkgDeps = pkg.workspaceDeps.filter((d) => packagesByName.has(d));
    if (groupPkgDeps.length === 0) continue;

    const knownPackages = new Set(groupPkgDeps);
    const imports = await scanImports(scan, pkg.repoPath, knownPackages, resolveImport);

    for (const imp of imports) {
      const providerPkg = packagesByName.get(imp.packageName);
      if (!providerPkg) continue;

      const qualifiedContract = `${imp.packageName}::${imp.symbolName}`;
      const key = `${pkg.groupPath}→${providerPkg.groupPath}::${qualifiedContract}\0${imp.providerFile ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const link: GroupManifestLink = {
        from: providerPkg.groupPath,
        to: pkg.groupPath,
        type: 'custom',
        contract: qualifiedContract,
        role: 'provider' as ContractRole,
        ...(imp.providerFile && { providerFile: imp.providerFile }),
      };
      links.push(link);
    }
  }

  return { links, discoveredPackages: packagesByGroupPath };
}
