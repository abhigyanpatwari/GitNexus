import { inSeries } from '../../../lib/utils.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { createTreeReleaser } from '../../tree-sitter/native-tree-release.js';
import type { ClassExtractor } from '../../ingestion/class-types.js';
import type { WorkspaceImport } from '../../ingestion/language-provider.js';
import type { SyntaxNode } from 'tree-sitter';
import { ParseTimeoutError, parseSourceSafe } from '../../tree-sitter/safe-parse.js';
import type { CypherExecutor } from '../contract-extractor.js';
import type { GroupManifestLink, ContractRole } from '../types.js';
import { findWorkspaceSources } from './workspace-files.js';

import { readSafeBounded } from './fs-utils.js';
import { getMaxFileSizeBytes } from '../../ingestion/utils/max-file-size.js';
import { logger } from '../../logger.js';
interface JavaProjectMeta {
  groupId: string;
  artifactId: string;
  basePackage: string;
  groupPath: string;
  repoPath: string;
  deps: string[];
}

interface ImportedSymbol {
  artifactKey: string;
  symbolName: string;
  providerFile?: string;
  providerLine?: number;
}

type XmlNode = Record<string, unknown>;

// POMs are static metadata. Parse hierarchy with a real XML parser, but do not
// invoke Maven or resolve the effective model. Properties, profiles, and remote
// parent resolution remain outside this extractor's deterministic boundary.
const pomParser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  trimValues: true,
  parseTagValue: false,
  processEntities: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

async function parseJavaManifest(
  repoPath: string,
): Promise<{ groupId: string; artifactId: string; deps: string[] } | null> {
  const pomPath = path.join(repoPath, 'pom.xml');
  try {
    const content = await fs.readFile(pomPath, 'utf-8');
    return parsePom(content);
  } catch {
    // Missing pom.xml — fall through to Gradle.
  }

  const gradleSidecars = await readGradleSidecars(repoPath);
  for (const name of ['build.gradle.kts', 'build.gradle']) {
    const gradlePath = path.join(repoPath, name);
    try {
      const content = await fs.readFile(gradlePath, 'utf-8');
      return parseGradle(content, repoPath, gradleSidecars);
    } catch {
      continue;
    }
  }

  return null;
}

interface GradleSidecars {
  propertiesGroup?: string;
  rootProjectName?: string;
  catalogLibraries: Map<string, string>;
  catalogBundles: Map<string, string[]>;
}

async function readIfPresent(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, 'utf-8');
  } catch {
    return undefined;
  }
}

async function readGradleSidecars(repoPath: string): Promise<GradleSidecars> {
  const [properties, settingsKts, settingsGroovy, catalog] = await Promise.all([
    readIfPresent(path.join(repoPath, 'gradle.properties')),
    readIfPresent(path.join(repoPath, 'settings.gradle.kts')),
    readIfPresent(path.join(repoPath, 'settings.gradle')),
    readIfPresent(path.join(repoPath, 'gradle', 'libs.versions.toml')),
  ]);

  const sidecars: GradleSidecars = {
    catalogLibraries: new Map(),
    catalogBundles: new Map(),
  };

  const groupMatch = properties?.match(/(?:^|\n)\s*group\s*=\s*([^\s#]+)/);
  if (groupMatch) sidecars.propertiesGroup = groupMatch[1];

  const settings = settingsKts ?? settingsGroovy;
  const nameMatch = settings?.match(/rootProject\.name\s*=\s*['"]([^'"]+)['"]/);
  if (nameMatch) sidecars.rootProjectName = nameMatch[1];

  if (catalog) {
    const parsed = parseGradleVersionCatalog(catalog);
    sidecars.catalogLibraries = parsed.libraries;
    sidecars.catalogBundles = parsed.bundles;
  }

  return sidecars;
}

function catalogAccessors(alias: string): string[] {
  const dotted = alias.replace(/[-_]/g, '.');
  const camel = alias.replace(/[-_]+([A-Za-z0-9])/g, (_, char: string) => char.toUpperCase());
  return [...new Set([alias, dotted, camel])];
}

function projectAccessorToArtifactId(accessor: string): string {
  const last = accessor.split('.').pop()!;
  return last.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`).replace(/^-/, '');
}

function moduleToGa(module: string): string | undefined {
  const parts = module.split(':');
  return parts.length >= 2 ? `${parts[0]}:${parts[1]}` : undefined;
}

function parseInlineTomlTable(rhs: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const match of rhs.matchAll(/([A-Za-z0-9_-]+)\s*=\s*['"]([^'"]+)['"]/g)) {
    fields[match[1]] = match[2];
  }
  return fields;
}

/** Default Gradle catalog (`gradle/libs.versions.toml`) — aliases only, no version resolution. */
function parseGradleVersionCatalog(toml: string): {
  libraries: Map<string, string>;
  bundles: Map<string, string[]>;
} {
  const libraries = new Map<string, string>();
  const bundles = new Map<string, string[]>();
  let section: 'libraries' | 'bundles' | 'other' = 'other';

  const addLibrary = (alias: string, ga: string) => {
    for (const accessor of catalogAccessors(alias)) libraries.set(accessor, ga);
  };

  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) {
      const name = header[1];
      section =
        name === 'libraries' || name.endsWith('.libraries')
          ? 'libraries'
          : name === 'bundles' || name.endsWith('.bundles')
            ? 'bundles'
            : 'other';
      continue;
    }

    if (section === 'libraries') {
      const dottedModule = line.match(/^([A-Za-z0-9._-]+)\.module\s*=\s*['"]([^'"]+)['"]$/);
      if (dottedModule) {
        const ga = moduleToGa(dottedModule[2]);
        if (ga) addLibrary(dottedModule[1], ga);
        continue;
      }
      const assignment = line.match(/^([A-Za-z0-9._-]+)\s*=\s*(.+)$/);
      if (!assignment) continue;
      const alias = assignment[1];
      const rhs = assignment[2].trim();
      const quoted = rhs.match(/^['"]([^'"]+)['"]$/);
      if (quoted) {
        const ga = moduleToGa(quoted[1]);
        if (ga) addLibrary(alias, ga);
        continue;
      }
      const table = parseInlineTomlTable(rhs);
      const ga = table.module
        ? moduleToGa(table.module)
        : table.group && table.name
          ? `${table.group}:${table.name}`
          : undefined;
      if (ga) addLibrary(alias, ga);
      continue;
    }

    if (section === 'bundles') {
      const assignment = line.match(/^([A-Za-z0-9._-]+)\s*=\s*\[([^\]]*)\]$/);
      if (!assignment) continue;
      const members = [...assignment[2].matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1]);
      for (const accessor of catalogAccessors(assignment[1])) bundles.set(accessor, members);
    }
  }

  return { libraries, bundles };
}

const GRADLE_GROUP_PATTERNS = [
  /(?:^|[\n{;])\s*(?:rootProject\.)?group\s*=\s*['"]([^'"]+)['"]/,
  /(?:^|[\n{;])\s*group\s+['"]([^'"]+)['"]/,
];

const GRADLE_COORD_CONFIGS =
  'implementation|api|compileOnly|runtimeOnly|testImplementation|testApi|testCompileOnly|compile|kapt|ksp|commonMainImplementation|commonMainApi';

const CATALOG_ALIAS = '([A-Za-z0-9_]+(?:\\.[A-Za-z0-9_]+)*)(?:\\.get\\(\\)|\\.asProvider\\(\\))?';

function gradleDepRe(suffix: string): RegExp {
  return new RegExp(`(?:${GRADLE_COORD_CONFIGS})\\s*${suffix}`, 'g');
}

function parseGradleGroup(content: string): string | undefined {
  for (const pattern of GRADLE_GROUP_PATTERNS) {
    const match = content.match(pattern);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function asXmlNode(value: unknown): XmlNode | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as XmlNode)
    : undefined;
}

function xmlText(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value).trim();
    return text || undefined;
  }
  const nested = asXmlNode(value)?.['#text'];
  if (nested === undefined) return undefined;
  return xmlText(nested);
}

function xmlChildText(node: XmlNode | undefined, name: string): string | undefined {
  return node ? xmlText(node[name]) : undefined;
}

function asList(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** Direct project dependencies only — not BOM, profiles, or plugin classpath. */
function collectProjectDependencies(project: XmlNode, deps: string[]): void {
  const dependencies = asXmlNode(project.dependencies);
  if (!dependencies) return;
  for (const dep of asList(dependencies.dependency)) {
    const depNode = asXmlNode(dep);
    const groupId = xmlChildText(depNode, 'groupId');
    const artifactId = xmlChildText(depNode, 'artifactId');
    if (groupId && artifactId) deps.push(`${groupId}:${artifactId}`);
  }
}

function parsePom(content: string): { groupId: string; artifactId: string; deps: string[] } | null {
  let parsed: unknown;
  try {
    // parseSourceSafe guards tree-sitter's Windows SIGSEGV by switching to a
    // chunked input callback above 16 KB; XMLParser only accepts XML text, so
    // routing POMs through it silently yields an empty document.
    // eslint-disable-next-line gitnexus/require-safe-parse
    parsed = pomParser.parse(content);
  } catch {
    return null;
  }

  const project = asXmlNode(asXmlNode(parsed)?.project);
  if (!project) return null;

  // Maven inherits groupId from <parent>, but artifactId is always the
  // project's own direct child and must never fall back to parent.artifactId.
  const groupId =
    xmlChildText(project, 'groupId') ?? xmlChildText(asXmlNode(project.parent), 'groupId');
  const artifactId = xmlChildText(project, 'artifactId');
  if (!groupId || !artifactId) return null;

  const deps: string[] = [];
  collectProjectDependencies(project, deps);
  return { groupId, artifactId, deps: [...new Set(deps)] };
}

function parseGradle(
  content: string,
  repoPath: string,
  sidecars: GradleSidecars = { catalogLibraries: new Map(), catalogBundles: new Map() },
): { groupId: string; artifactId: string; deps: string[] } | null {
  // Static text + default catalog file. Do not execute Gradle.
  const groupId = parseGradleGroup(content) ?? sidecars.propertiesGroup ?? '';
  if (!groupId) return null;

  const artifactId = sidecars.rootProjectName ?? path.basename(repoPath);
  const { catalogLibraries, catalogBundles } = sidecars;

  const deps: string[] = [];
  const pushCatalogAlias = (alias: string) => {
    const ga = catalogLibraries.get(alias);
    if (ga) deps.push(ga);
  };

  const namedPattern = gradleDepRe(
    `(?:\\(\\s*)?(?:group\\s*=\\s*['"](?<group1>[^'"]+)['"]\\s*,\\s*name\\s*=\\s*['"](?<name1>[^'"]+)['"]|name\\s*=\\s*['"](?<name2>[^'"]+)['"]\\s*,\\s*group\\s*=\\s*['"](?<group2>[^'"]+)['"]|group:\\s*['"](?<group3>[^'"]+)['"]\\s*,\\s*name:\\s*['"](?<name3>[^'"]+)['"]|name:\\s*['"](?<name4>[^'"]+)['"]\\s*,\\s*group:\\s*['"](?<group4>[^'"]+)['"])`,
  );
  for (const match of content.matchAll(namedPattern)) {
    const group =
      match.groups?.group1 ?? match.groups?.group2 ?? match.groups?.group3 ?? match.groups?.group4;
    const name =
      match.groups?.name1 ?? match.groups?.name2 ?? match.groups?.name3 ?? match.groups?.name4;
    if (group && name) deps.push(`${group}:${name}`);
  }

  for (const match of content.matchAll(
    gradleDepRe(`(?:\\(\\s*)?libs(?:\\.libraries)?\\.(?!bundles\\.|plugins\\.)${CATALOG_ALIAS}`),
  )) {
    pushCatalogAlias(match[1]);
  }

  for (const match of content.matchAll(
    gradleDepRe(`(?:\\(\\s*)?libs\\.bundles\\.${CATALOG_ALIAS}`),
  )) {
    for (const member of catalogBundles.get(match[1]) ?? []) {
      for (const accessor of catalogAccessors(member)) pushCatalogAlias(accessor);
    }
  }

  for (const match of content.matchAll(gradleDepRe(`\\(\\s*projects\\.([A-Za-z][A-Za-z0-9.]*)`))) {
    deps.push(`${groupId}:${projectAccessorToArtifactId(match[1])}`);
  }

  for (const match of content.matchAll(
    gradleDepRe(`(?:\\(\\s*['"]([^'"]+)['"]\\s*\\)|['"]([^'"]+)['"])`),
  )) {
    const coord = match[1] ?? match[2];
    if (!coord) continue;
    const parts = coord.split(':');
    if (parts.length >= 2) deps.push(`${parts[0]}:${parts[1]}`);
  }

  for (const match of content.matchAll(
    gradleDepRe(`(?:\\(\\s*)?project\\s*\\(\\s*['"]([^'"]+)['"]\\s*\\)`),
  )) {
    deps.push(`${groupId}:${match[1].replace(/^:/, '')}`);
  }

  return { groupId, artifactId, deps: [...new Set(deps)] };
}

function deriveBasePackage(groupId: string, artifactId: string): string {
  const sanitized = artifactId.replace(/-/g, '.');
  if (groupId.endsWith(`.${sanitized}`) || groupId === sanitized) {
    return groupId;
  }
  return `${groupId}.${sanitized}`;
}

function isTestSource(file: string): boolean {
  return /(?:^|[/\\])src[/\\](?:test|testFixtures|[\w-]+Test)[/\\]/.test(file);
}

type SourceIndex = {
  files: Map<string, string[]>;
  imports: { ref: WorkspaceImport; testSource: boolean }[];
};

// Collect import references and declaration candidates in a single pass.
// Only candidates for a requested type will need a full declaration parse.
async function indexWorkspaceTypes(
  repoPath: string,
  collectImports: boolean,
  releaseTrees: ReturnType<typeof createTreeReleaser>,
): Promise<SourceIndex> {
  const files = new Map<string, string[]>();
  const imports: SourceIndex['imports'] = [];
  for (const file of await findJavaFiles(repoPath)) {
    const absPath = path.join(repoPath, file);
    const content = await readSafeBounded(repoPath, file, getMaxFileSizeBytes());
    if (!content) continue;
    for (const type of typeNamesOf(absPath, content)) {
      const paths = files.get(type) ?? [];
      paths.push(absPath);
      files.set(type, paths);
    }
    if (collectImports && content.includes('import')) {
      const testSource = isTestSource(file);
      for (const ref of await workspaceImports(absPath, content)) imports.push({ ref, testSource });
      await releaseTrees();
    }
  }
  return { files, imports };
}

function workspaceMemberTypeLookup(consumers: Set<string>) {
  const sources = new Map<string, SourceIndex>();
  const typesByFile = new Map<string, Map<string, number>>();
  const releaseTrees = createTreeReleaser();
  async function index(repoPath: string) {
    let result = sources.get(repoPath);
    if (!result) {
      result = await indexWorkspaceTypes(repoPath, consumers.has(repoPath), releaseTrees);
      sources.set(repoPath, result);
    }
    return result;
  }
  async function memberTypes(repoPath: string, file: string) {
    let types = typesByFile.get(file);
    if (!types) {
      await releaseTrees();
      types = await readJavaMemberTypes(repoPath, file);
      typesByFile.set(file, types);
    }
    return types;
  }
  async function declaresType(repoPath: string, imported: string, allowTests = false) {
    const { files } = await index(repoPath);
    // Include the enclosing type for member declarations.
    const candidates = new Set(imported.split('.').flatMap((name) => files.get(name) ?? []));
    for (const file of candidates) {
      if (!allowTests && isTestSource(path.relative(repoPath, file))) continue;
      const types = await memberTypes(repoPath, file);
      if (!types.has(imported)) continue;
      // Other graph labels, including methods, can share this type's name.
      const providerFile = path.relative(repoPath, file).split(path.sep).join('/');
      return { providerFile, providerLine: types.get(imported) };
    }
    return undefined;
  }
  return { declaresType, index };
}

function typeNamesOf(file: string, content: string): Set<string> {
  const names = new Set([path.parse(file).name]);
  for (const match of content.matchAll(/\b(?:class|interface|object|enum|record)\s+(\w+)/g))
    names.add(match[1]);
  return names;
}

async function readJavaMemberTypes(repoPath: string, file: string) {
  const names = new Map<string, number>();
  const content = await readSafeBounded(
    repoPath,
    path.relative(repoPath, file),
    getMaxFileSizeBytes(),
  );
  if (!content) return names;
  const { getProviderForFile } = await import('../../ingestion/languages/index.js');
  const provider = getProviderForFile(file);
  const extractor = provider?.classExtractor;
  if (!provider || !extractor) return names;
  const { createParserForLanguage, isLanguageAvailable } =
    await import('../../tree-sitter/parser-loader.js');
  if (!isLanguageAvailable(provider.id, file)) return names;
  const parser = await createParserForLanguage(provider.id, file);
  let root: SyntaxNode;
  try {
    root = parseSourceSafe(parser, content, undefined, undefined, file).rootNode;
  } catch (error) {
    if (error instanceof ParseTimeoutError) {
      logger.warn(
        { file, budgetMs: error.budgetMs },
        'Skipping workspace declarations after parse timeout',
      );
      return names;
    }
    throw error;
  }
  return declaredTypes(root, extractor);
}

function typeDeclarationName(node: SyntaxNode, extractor: ClassExtractor) {
  if (node.type === 'annotation_type_declaration') {
    const name = node.childForFieldName('name');
    if (name) return extractor.qualifyScopeName?.(node, name.text);
  }
  return extractor.extract(node)?.qualifiedName;
}

function declaredTypes(root: SyntaxNode, extractor: ClassExtractor) {
  const names = new Map<string, number>();
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (!node) break;
    // A local class in a function or initializer cannot be imported.
    if (node.type === 'block' || node.type === 'function_body' || node.type === 'lambda_literal')
      continue;
    const qualifiedName = typeDeclarationName(node, extractor);
    if (qualifiedName) names.set(qualifiedName, node.startPosition.row);
    for (const child of node.namedChildren) pending.push(child);
  }
  return names;
}

async function workspaceImports(file: string, content: string) {
  const { getProviderForFile } = await import('../../ingestion/languages/index.js');
  const provider = getProviderForFile(file);
  try {
    return (
      provider
        ?.readWorkspaceImports?.(content, file)
        .filter(({ name }) => !provider.isExternalModuleSpecifier?.(name)) ?? []
    );
  } catch (error) {
    logger.warn({ err: error, filePath: file }, 'Could not read workspace imports from this file');
    return [];
  }
}

async function scanJavaImports(
  repoPath: string,
  dependencies: JavaProjectMeta[],
  { declaresType, index }: ReturnType<typeof workspaceMemberTypeLookup>,
): Promise<ImportedSymbol[]> {
  const results: ImportedSymbol[] = [];
  const { imports } = await index(repoPath);

  // A package often differs from the coordinates: `com.acme:auth-client` can contain `com.acme.auth`.
  // So look for the declared type first. Generated types have no source, for them the name decides.
  // Null means a local or ambiguous declaration. Only a missing declaration
  // (undefined) may fall back to a generated type's package coordinates.
  type Owner = JavaProjectMeta | null | undefined;
  const owners = new Map<string, Owner>();
  async function findProvider(importedName: string, testSource: boolean): Promise<Owner> {
    if (!importedName.includes('.')) return undefined;
    const key = `${testSource}:${importedName}`;
    if (!owners.has(key)) owners.set(key, await resolveOwner(importedName, testSource));
    return owners.get(key);
  }

  async function resolveOwner(type: string, testSource: boolean): Promise<Owner> {
    if (await declaresType(repoPath, type, testSource)) return null;
    let owner: JavaProjectMeta | undefined;
    for (const dep of dependencies) {
      if (!(await declaresType(dep.repoPath, type))) continue;
      if (owner) return null; // ambiguous declaration
      owner = dep;
    }
    return owner;
  }

  function coordinateOwner(type: string) {
    const candidates = dependencies.filter(
      (dep) => type === dep.basePackage || type.startsWith(dep.basePackage + '.'),
    );
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  for (const { ref, testSource } of imports) {
    const symbol = await importedSymbol(ref, testSource);
    if (symbol) results.push(symbol);
  }

  async function importOwner(ref: WorkspaceImport, testSource: boolean) {
    const { name, isStatic } = ref;
    const dot = name.lastIndexOf('.');
    const parent = name.slice(0, dot);
    // Both static and ordinary on-demand imports can name a type's members.
    if (isStatic || name.endsWith('.*'))
      return { owner: parent, provider: await findProvider(parent, testSource) };
    const provider = await findProvider(name, testSource);
    if (provider === undefined && ref.mayImportMembers && dot > 0) {
      const enclosing = await findProvider(parent, testSource);
      // Generated code can be absent from the checkout. A member such as
      // Generated.parse then belongs to the enclosing type, if identifiable.
      if (
        enclosing !== undefined ||
        (isPascalCase(parent.slice(parent.lastIndexOf('.') + 1)) &&
          !isPascalCase(name.slice(dot + 1)))
      )
        return { owner: parent, provider: enclosing };
    }
    return { owner: name, provider };
  }

  async function importedSymbol(
    ref: WorkspaceImport,
    testSource: boolean,
  ): Promise<ImportedSymbol | undefined> {
    const resolved = await importOwner(ref, testSource);
    // null records a local or ambiguous declaration. Never guess its owner.
    if (resolved.provider === null) return;
    const provider = resolved.provider ?? coordinateOwner(resolved.owner);
    if (!provider) return;
    const member =
      ref.isStatic && !ref.name.endsWith('.*')
        ? await declaresType(provider.repoPath, ref.name)
        : undefined;
    const owner = member ? ref.name : resolved.owner;
    const symbolName = owner.slice(owner.lastIndexOf('.') + 1);
    const declaration = member ?? (await declaresType(provider.repoPath, owner));
    if (!declaration && !isPascalCase(symbolName)) return;
    return {
      artifactKey: provider.groupId + ':' + provider.artifactId,
      symbolName,
      ...declaration,
    };
  }

  return results;
}

function isPascalCase(name: string): boolean {
  return /^[A-Z][A-Za-z0-9]*$/.test(name);
}

function findJavaFiles(repoPath: string): Promise<string[]> {
  return findWorkspaceSources(repoPath, 'jvm');
}

export interface JavaWorkspaceResult {
  links: GroupManifestLink[];
  discoveredProjects: Map<string, JavaProjectMeta>;
}

export async function extractJavaWorkspaceLinks(
  repos: Record<string, string>,
  repoPaths: Map<string, string>,
  _dbExecutors?: Map<string, CypherExecutor>,
): Promise<JavaWorkspaceResult> {
  const projectsByKey = new Map<string, JavaProjectMeta>();
  const projectsByGroupPath = new Map<string, JavaProjectMeta>();

  for (const [groupPath] of Object.entries(repos)) {
    const repoPath = repoPaths.get(groupPath);
    if (!repoPath) continue;

    const manifest = await parseJavaManifest(repoPath);
    if (!manifest) continue;

    const key = `${manifest.groupId}:${manifest.artifactId}`;
    const meta: JavaProjectMeta = {
      groupId: manifest.groupId,
      artifactId: manifest.artifactId,
      basePackage: deriveBasePackage(manifest.groupId, manifest.artifactId),
      groupPath,
      repoPath,
      deps: manifest.deps,
    };
    const existing = projectsByKey.get(key);
    if (existing) {
      logger.warn(
        `[java-workspace-extractor] duplicate artifact "${key}" in "${groupPath}" and "${existing.groupPath}" — skipping "${groupPath}"`,
      );
      continue;
    }
    projectsByKey.set(key, meta);
    projectsByGroupPath.set(groupPath, meta);
  }

  const links: GroupManifestLink[] = [];
  const seen = new Set<string>();

  const scans = projectImportScans(projectsByGroupPath.values(), projectsByKey);
  await inSeries(scans, async ({ proj, scan }) => {
    const imports = await scan;
    for (const imp of imports) {
      const providerProj = projectsByKey.get(imp.artifactKey);
      if (!providerProj) continue;

      const qualifiedContract = `${providerProj.artifactId}::${imp.symbolName}`;
      const dedupKey = `${proj.groupPath}→${providerProj.groupPath}::${qualifiedContract}\0${imp.providerFile ?? ''}\0${imp.providerLine ?? ''}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const link: GroupManifestLink = {
        from: providerProj.groupPath,
        to: proj.groupPath,
        type: 'custom',
        contract: qualifiedContract,
        role: 'provider' as ContractRole,
        ...(imp.providerFile ? { providerFile: imp.providerFile } : {}),
        ...(imp.providerLine === undefined ? {} : { providerLine: imp.providerLine }),
      };
      links.push(link);
    }
  });

  return { links, discoveredProjects: projectsByGroupPath };
}

// Start each repository scan on demand to bound filesystem and parser work.
function* projectImportScans(
  projects: Iterable<JavaProjectMeta>,
  projectsByKey: ReadonlyMap<string, JavaProjectMeta>,
) {
  const all = [...projects];
  const consumers = new Set(
    all.filter((p) => p.deps.some((dep) => projectsByKey.has(dep))).map((p) => p.repoPath),
  );
  const lookup = workspaceMemberTypeLookup(consumers);
  for (const proj of all) {
    const dependencies = proj.deps
      .map((dep) => projectsByKey.get(dep))
      .filter((dep) => dep !== undefined);
    if (dependencies.length === 0) continue;
    yield { proj, scan: scanJavaImports(proj.repoPath, dependencies, lookup) };
  }
}
