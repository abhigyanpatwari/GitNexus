/**
 * Phase: symfonyConfig
 *
 * Detects Symfony container projects, stamps PHP DI metadata for the shared
 * `di` phase, and reads `config/services*.yaml` aliases when present (#1857).
 *
 * @deps    parse
 * @reads   filesystem (services.yaml / services.php / services.xml / composer.json),
 *          graph (Class / Method nodes)
 * @writes  graph Class/Method properties (`symfonyDiProvider`, constructor enable)
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Minimatch } from 'minimatch';
import { SupportedLanguages, type GraphNode } from 'gitnexus-shared';
import { isProviderMatch } from '../../di-extractors/types.js';
import { directoryOf } from '../../scope-resolution/utils/name-fallback-visibility.js';
import { applicationRootResolver } from './application-root.js';
import { asciiLowerCase } from './qualified-function.js';
import type { PipelinePhase, PipelineContext, PhaseResult } from '../../pipeline-phases/types.js';
import { getPhaseOutput } from '../../pipeline-phases/types.js';
import type { ParseOutput } from '../../pipeline-phases/parse.js';
import {
  SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY,
  SYMFONY_DI_PROVIDER_PROPERTY,
  defaultSymfonyProvider,
} from './symfony.js';
import { normalizeQualifiedName } from '../../utils/qualified-name.js';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml') as typeof import('js-yaml');

const MAX_CONFIG_FILE_BYTES = 2 * 1024 * 1024;

const SYMFONY_UNKNOWN_SCALAR_TAG = yaml.defineScalarTag('!', {
  matchByTagPrefix: true,
  resolve: (source: string) => source,
  identify: () => false,
});
const SYMFONY_UNKNOWN_SEQUENCE_TAG = yaml.defineSequenceTag('!', {
  matchByTagPrefix: true,
  create: () => [] as unknown[],
  addItem: (carrier: unknown[], item: unknown) => {
    carrier.push(item);
  },
  identify: () => false,
});
const SYMFONY_UNKNOWN_MAPPING_TAG = yaml.defineMappingTag('!', {
  matchByTagPrefix: true,
  create: () => Object.create(null) as Record<string, unknown>,
  // Keep the same scalar key checks as untagged mappings.
  addPair: yaml.mapTag.addPair,
  has: yaml.mapTag.has,
  keys: yaml.mapTag.keys,
  get: yaml.mapTag.get,
  identify: () => false,
});
const SYMFONY_YAML_SCHEMA = yaml.CORE_SCHEMA.withTags(
  yaml.mergeTag,
  yaml.timestampTag,
  yaml.binaryTag,
  yaml.omapTag,
  yaml.pairsTag,
  yaml.setTag,
  SYMFONY_UNKNOWN_SCALAR_TAG,
  SYMFONY_UNKNOWN_SEQUENCE_TAG,
  SYMFONY_UNKNOWN_MAPPING_TAG,
);

export interface SymfonyConfigOutput {
  aliasesApplied: number;
  aliasesFound: number;
}

export interface SymfonyServiceAlias {
  interfaceName: string;
  implementationName: string;
  filePath: string;
}

const SERVICES_BASE_YAML_RE = /(?:^|\/)config\/services\.ya?ml$/i;
const SERVICES_DIR_YAML_RE = /(?:^|\/)config\/services\/.+\.ya?ml$/i;
const SERVICES_ENV_YAML_RE = /(?:^|\/)config\/services_([a-z0-9]+)\.ya?ml$/i;
const SERVICES_BASE_PHP_RE = /(?:^|\/)config\/services\.php$/i;
const SERVICES_BASE_XML_RE = /(?:^|\/)config\/services\.xml$/i;
const SERVICES_ENV_PHP_RE = /(?:^|\/)config\/services_([a-z0-9]+)\.php$/i;
const SERVICES_ENV_XML_RE = /(?:^|\/)config\/services_([a-z0-9]+)\.xml$/i;

/** Packages that imply a Symfony DI container — not `symfony/runtime`. */
const SYMFONY_COMPOSER_PACKAGES: ReadonlySet<string> = new Set([
  'symfony/framework-bundle',
  'symfony/dependency-injection',
]);

function matchesSelectedEnv(fileEnv: string, selectedEnv: string | undefined): boolean {
  return (
    selectedEnv !== undefined &&
    selectedEnv.length > 0 &&
    fileEnv.toLowerCase() === selectedEnv.toLowerCase()
  );
}

export function isServicesYaml(filePath: string, env?: string): boolean {
  const normalized = filePath.replaceAll('\\', '/');
  if (SERVICES_BASE_YAML_RE.test(normalized) || SERVICES_DIR_YAML_RE.test(normalized)) {
    return true;
  }
  const match = SERVICES_ENV_YAML_RE.exec(normalized);
  return match !== null && matchesSelectedEnv(match[1], env);
}

export function isServicesPhpOrXml(filePath: string, env?: string): boolean {
  const normalized = filePath.replaceAll('\\', '/');
  if (SERVICES_BASE_PHP_RE.test(normalized) || SERVICES_BASE_XML_RE.test(normalized)) {
    return true;
  }
  const phpMatch = SERVICES_ENV_PHP_RE.exec(normalized);
  if (phpMatch !== null) return matchesSelectedEnv(phpMatch[1], env);
  const xmlMatch = SERVICES_ENV_XML_RE.exec(normalized);
  return xmlMatch !== null && matchesSelectedEnv(xmlMatch[1], env);
}

function stripServiceId(raw: string): string {
  let id = raw.trim();
  if (id.startsWith('@')) id = id.slice(1);
  if (id.startsWith('\\')) id = id.slice(1);
  return id;
}

function typeKey(raw: string): string {
  return normalizeQualifiedName(stripServiceId(raw));
}

function simpleName(fqcn: string): string {
  const cleaned = typeKey(fqcn);
  const idx = cleaned.lastIndexOf('.');
  return idx === -1 ? cleaned : cleaned.slice(idx + 1);
}

function namesEqual(a: string, b: string): boolean {
  return asciiLowerCase(a) === asciiLowerCase(b);
}

/**
 * Extract Interface → Impl aliases from a parsed Symfony services mapping.
 *
 * Recognizes:
 * - `App\Log\Logger: '@App\Log\FileLogger'`
 * - `App\Log\Logger: { alias: App\Log\FileLogger }`
 */
export function extractSymfonyServiceAliases(
  services: unknown,
  filePath: string,
): SymfonyServiceAlias[] {
  if (services === null || typeof services !== 'object' || Array.isArray(services)) return [];
  const map = services as Record<string, unknown>;
  const aliases: SymfonyServiceAlias[] = [];

  for (const [key, value] of Object.entries(map)) {
    if (key.startsWith('_')) continue;
    if (typeof value === 'string' && value.trim().startsWith('@')) {
      aliases.push({
        interfaceName: stripServiceId(key),
        implementationName: stripServiceId(value),
        filePath,
      });
      continue;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      continue;
    }
    const alias = (value as Record<string, unknown>).alias;
    if (typeof alias === 'string' && alias.trim().length > 0) {
      aliases.push({
        interfaceName: stripServiceId(key),
        implementationName: stripServiceId(alias),
        filePath,
      });
    }
  }
  return aliases;
}

/** Map custom service IDs (`app.file_logger`) to their declared `class:`. */
export function extractSymfonyServiceIdClasses(services: unknown): Map<string, string> {
  const idToClass = new Map<string, string>();
  if (services === null || typeof services !== 'object' || Array.isArray(services)) {
    return idToClass;
  }
  const map = services as Record<string, unknown>;
  for (const [key, value] of Object.entries(map)) {
    if (key.startsWith('_')) continue;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    const className = (value as Record<string, unknown>).class;
    if (typeof className !== 'string' || className.trim().length === 0) continue;
    idToClass.set(stripServiceId(key), stripServiceId(className));
  }
  return idToClass;
}

export function resolveSymfonyImplementationName(
  implementationName: string,
  serviceIdToClass: ReadonlyMap<string, string>,
): string {
  const direct = serviceIdToClass.get(implementationName);
  if (direct !== undefined) return direct;
  const lower = implementationName.toLowerCase();
  for (const [serviceId, className] of serviceIdToClass) {
    if (serviceId.toLowerCase() === lower) return className;
  }
  return implementationName;
}

export interface SymfonyServicesParseResult {
  aliases: SymfonyServiceAlias[];
  serviceIdToClass: Map<string, string>;
}

export function parseSymfonyServicesYaml(content: string, filePath: string): SymfonyServiceAlias[] {
  return parseSymfonyServicesDocument(content, filePath).aliases;
}

export function parseSymfonyServicesDocument(
  content: string,
  filePath: string,
): SymfonyServicesParseResult {
  return serviceDefinitions(loadDocument(content).services, filePath);
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function loadDocument(content: string): Record<string, unknown> {
  try {
    const doc: unknown = yaml.load(content, { schema: SYMFONY_YAML_SCHEMA });
    if (isMapping(doc)) return doc;
  } catch {
    // A malformed document contributes no services or imports.
  }
  return {};
}

function serviceDefinitions(services: unknown, filePath: string): SymfonyServicesParseResult {
  return {
    aliases: extractSymfonyServiceAliases(services, filePath),
    serviceIdToClass: extractSymfonyServiceIdClasses(services),
  };
}

export function classMatchesName(
  nodeName: string,
  qualifiedName: unknown,
  wanted: string,
): boolean {
  const target = typeKey(wanted);
  const targetSimple = simpleName(wanted);
  const wantedIsFqcn = target.includes('.');

  if (typeof qualifiedName === 'string' && qualifiedName.length > 0) {
    const q = typeKey(qualifiedName);
    if (namesEqual(q, target)) return true;
    if (!wantedIsFqcn && namesEqual(simpleName(qualifiedName), target)) return true;
    return false;
  }

  return namesEqual(nodeName, target) || namesEqual(nodeName, targetSimple);
}

function servicesYamlLoadRank(filePath: string): number {
  const normalized = filePath.replaceAll('\\', '/');
  if (SERVICES_DIR_YAML_RE.test(normalized)) return 2;
  if (SERVICES_ENV_YAML_RE.test(normalized)) return 1;
  return 0;
}

async function collectServiceYamlPaths(
  repoPath: string,
  allPaths: readonly string[],
  env?: string,
): Promise<string[]> {
  // Only paths admitted by the repository scan (honours ignore rules / size caps).
  const existing: string[] = [];
  for (const rel of allPaths.filter((p) => isServicesYaml(p, env))) {
    const filePath = path.isAbsolute(rel) ? rel : path.join(repoPath, rel);
    try {
      const stat = await fs.stat(filePath);
      if (stat.isFile() && stat.size <= MAX_CONFIG_FILE_BYTES) {
        existing.push(filePath);
      }
    } catch {
      // missing
    }
  }
  existing.sort((a, b) => {
    const rank = servicesYamlLoadRank(a) - servicesYamlLoadRank(b);
    if (rank !== 0) return rank;
    return a.localeCompare(b);
  });
  return existing;
}

async function composerRequiresSymfony(repoPath: string): Promise<boolean> {
  const composerPath = path.join(repoPath, 'composer.json');
  try {
    const stat = await fs.stat(composerPath);
    if (!stat.isFile() || stat.size > MAX_CONFIG_FILE_BYTES) return false;
    const raw = await fs.readFile(composerPath, 'utf8');
    const json = JSON.parse(raw) as {
      require?: Record<string, string>;
      'require-dev'?: Record<string, string>;
    };
    const packages = { ...json.require, ...json['require-dev'] };
    return Object.keys(packages).some((name) => SYMFONY_COMPOSER_PACKAGES.has(name));
  } catch {
    return false;
  }
}

interface ServiceDocument extends SymfonyServicesParseResult {
  filePath: string;
  services: Record<string, unknown>;
}

/** Match paths already admitted by the scan. A resource is relative to its
 * declaring document and can name a directory, a file, or a glob. */
function resourceMatcher(filePath: string, resource: unknown, exclude: unknown) {
  const matchesResource = (value: unknown) => {
    if (typeof value !== 'string' || !value || value.includes('%') || value.startsWith('/')) {
      return undefined;
    }
    const pattern = path.posix.join(directoryOf(filePath), value).replace(/\/$/, '');
    if (pattern === '.') return () => true;
    if (!/[*?[{]/.test(pattern)) {
      return (file: string) => file === pattern || file.startsWith(pattern + '/');
    }
    try {
      const glob = new Minimatch(pattern, {
        platform: 'linux',
        nonegate: true,
        noext: true,
        nocomment: true,
        braceExpandMax: 256,
      });
      return (file: string) => {
        for (let part = file; part; part = directoryOf(part)) {
          if (glob.match(part)) return true;
        }
        return false;
      };
    } catch {
      return undefined;
    }
  };
  const include = matchesResource(resource);
  const excluded = Array.isArray(exclude) ? exclude : [exclude];
  const skip = exclude === undefined ? [] : excluded.map(matchesResource);
  return (file: string) => !!include?.(file) && !skip.some((matches) => !matches || matches(file));
}

/** Symfony loads imports in declaration order before the importing file.
 * Never use an import as a filesystem path or load an unreferenced sibling. */
async function readServiceConfigurations(
  repoPath: string,
  yamlPaths: readonly string[],
): Promise<ServiceDocument[]> {
  const documents: ServiceDocument[] = [];
  const visited = new Set<string>();
  const importable = yamlPaths.filter((file) => SERVICES_DIR_YAML_RE.test(file));
  async function loadImports(filePath: string, imports: unknown): Promise<void> {
    if (!Array.isArray(imports)) return;
    for (const entry of imports) {
      const matches = isMapping(entry)
        ? resourceMatcher(filePath, entry.resource, entry.exclude)
        : resourceMatcher(filePath, entry, undefined);
      for (const candidate of importable) {
        if (matches(candidate)) await load(candidate);
      }
    }
  }

  async function load(filePath: string): Promise<void> {
    if (visited.has(filePath)) return;
    visited.add(filePath);
    let content: string;
    try {
      content = await fs.readFile(path.join(repoPath, filePath), 'utf8');
    } catch {
      return;
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_CONFIG_FILE_BYTES) return;
    const doc = loadDocument(content);
    await loadImports(filePath, doc.imports);
    if (isMapping(doc.services)) {
      documents.push({
        filePath,
        services: doc.services,
        ...serviceDefinitions(doc.services, filePath),
      });
    }
  }
  for (const filePath of yamlPaths) {
    if (!SERVICES_DIR_YAML_RE.test(filePath)) await load(filePath);
  }
  return documents;
}

interface SymfonyProject {
  enabled: boolean;
  yamlPaths: string[];
  documents: ServiceDocument[];
  classes: Map<string, GraphNode[]>;
}

function servicesRoot(filePath: string): string {
  const config = filePath.toLowerCase().lastIndexOf('config/services');
  return config > 0 ? filePath.slice(0, config - 1) : '';
}

/** All admitted Composer manifests are project boundaries, including those
 * that do not load a Symfony container. A services file also marks a root. */
async function collectSymfonyProjects(
  repoPath: string,
  allPaths: readonly string[],
  env?: string,
): Promise<Map<string, SymfonyProject>> {
  const projects = new Map<string, SymfonyProject>();
  function projectAt(root: string): SymfonyProject {
    let project = projects.get(root);
    if (!project) {
      project = { enabled: false, yamlPaths: [], documents: [], classes: new Map() };
      projects.set(root, project);
    }
    return project;
  }
  for (const filePath of await collectServiceYamlPaths(repoPath, allPaths, env)) {
    const relative = path.relative(repoPath, filePath).replaceAll('\\', '/');
    const root = servicesRoot(relative);
    // Entry files are sorted first. A potential import alone is no container.
    if (SERVICES_DIR_YAML_RE.test(relative) && !projects.has(root)) continue;
    const project = projectAt(root);
    project.enabled = true;
    project.yamlPaths.push(relative);
  }
  for (const filePath of allPaths) {
    const relative = (
      path.isAbsolute(filePath) ? path.relative(repoPath, filePath) : filePath
    ).replaceAll('\\', '/');
    if (isServicesPhpOrXml(relative, env)) {
      projectAt(servicesRoot(relative)).enabled = true;
    } else if (relative === 'composer.json' || relative.endsWith('/composer.json')) {
      const root = directoryOf(relative);
      const project = projectAt(root);
      project.enabled ||= await composerRequiresSymfony(path.join(repoPath, root));
    }
  }
  for (const project of projects.values()) {
    project.documents = await readServiceConfigurations(repoPath, project.yamlPaths);
  }
  return projects;
}

/** A registered class can supply a dependency even when its own constructor
 * is not autowired. Keep project-level inference for Composer and alias-only
 * configurations that supply no service discovery rules. */
function serviceRegistrations({ yamlPaths, documents }: SymfonyProject) {
  interface ServiceRegistration {
    order: number;
    autowire: boolean;
  }
  const explicit = new Map<string, ServiceRegistration>();
  const resources: (ServiceRegistration & {
    namespace: string;
    matches: (file: string) => boolean;
  })[] = [];
  const aliasTargets = new Set(
    documents.flatMap((doc) => doc.aliases.map((a) => a.implementationName)),
  );
  let infer = yamlPaths.length === 0 || aliasTargets.size > 0;
  let order = 0;
  function register(
    filePath: string,
    defaults: Record<string, unknown>,
    id: string,
    value: unknown,
  ) {
    if (id.startsWith('_') || typeof value === 'string') return;
    const service = isMapping(value) ? value : {};
    if ('alias' in service) return;
    // A custom ID with only a class mapping can be part of an alias table.
    // Any other definition gives us a registration list to use instead.
    if (!aliasTargets.has(id) || !('class' in service) || 'autowire' in service) infer = false;
    const autowire = (service.autowire ?? defaults.autowire) === true && !service.factory;
    if ('resource' in service) {
      const prefix = typeof service.namespace === 'string' ? service.namespace : id;
      resources.push({
        namespace: asciiLowerCase(typeKey(prefix)) + '.',
        matches: resourceMatcher(filePath, service.resource, service.exclude),
        order: ++order,
        autowire,
      });
    } else {
      const name = typeof service.class === 'string' ? service.class : id;
      explicit.set(asciiLowerCase(typeKey(name)), { order: ++order, autowire });
    }
  }

  for (const { filePath, services } of documents) {
    const defaults = isMapping(services._defaults) ? services._defaults : {};
    if ('autowire' in defaults) infer = false;
    for (const [id, value] of Object.entries(services)) register(filePath, defaults, id, value);
  }
  return (node: GraphNode): boolean | undefined => {
    if (infer) return true;
    const { name, qualifiedName, filePath } = node.properties;
    const key = asciiLowerCase(typeKey(typeof qualifiedName === 'string' ? qualifiedName : name));
    let definition = explicit.get(key);
    for (const rule of resources) {
      if (definition && rule.order < definition.order) continue;
      if (key.startsWith(rule.namespace) && rule.matches(filePath)) definition = rule;
    }
    return definition?.autowire;
  };
}

function stampPhpDiMetadata(
  ctx: PipelineContext,
  projects: ReadonlyMap<string, SymfonyProject>,
): void {
  const rootOf = applicationRootResolver((dir) => projects.has(dir));
  const registrations = new Map(
    [...projects].map(([root, project]) => [root, serviceRegistrations(project)]),
  );
  const autowired = new Map<string, string>();
  ctx.graph.forEachNode((node) => {
    if (node.properties.language !== SupportedLanguages.PHP) return;
    if (node.label !== 'Class' && node.label !== 'Interface') return;
    const root = rootOf(node.properties.filePath);
    if (root === null) return;
    const project = projects.get(root);
    if (!project?.enabled) return;
    if (node.label === 'Interface' || node.properties.isAbstract === true) {
      node.properties.diScope = root;
      return;
    }
    const autowire = registrations.get(root)?.(node);
    // Keep unregistered classes out of the container's structural subtype lookup too.
    if (autowire === undefined) return;
    node.properties.diScope = root;
    if (autowire) autowired.set(node.id, root);
    const base = defaultSymfonyProvider(node);
    if (!base) return;
    node.properties[SYMFONY_DI_PROVIDER_PROPERTY] = base;
    const key = asciiLowerCase(node.properties.name);
    const bucket = project.classes.get(key) ?? [];
    bucket.push(node);
    project.classes.set(key, bucket);
  });
  for (const { sourceId, targetId } of ctx.graph.iterRelationshipsByType('HAS_METHOD')) {
    const root = autowired.get(sourceId);
    if (root === undefined) continue;
    const method = ctx.graph.getNode(targetId);
    if (method?.properties.name.toLowerCase() !== '__construct') continue;
    method.properties.diScope = root;
    method.properties[SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY] = true;
  }
}

function applyServiceAliases({ documents, classes }: SymfonyProject): SymfonyConfigOutput {
  // Later files (env-suffixed) override earlier aliases for the same interface.
  const aliasesByInterface = new Map<string, SymfonyServiceAlias>();
  const serviceIdToClass = new Map<string, string>();
  for (const parsed of documents) {
    for (const id of Object.keys(parsed.services)) {
      aliasesByInterface.delete(asciiLowerCase(typeKey(id)));
      serviceIdToClass.delete(stripServiceId(id));
    }
    for (const alias of parsed.aliases) {
      const key = asciiLowerCase(typeKey(alias.interfaceName));
      if (key) aliasesByInterface.set(key, alias);
    }
    for (const [serviceId, className] of parsed.serviceIdToClass) {
      serviceIdToClass.set(serviceId, className);
    }
  }
  const aliases = [...aliasesByInterface.values()];

  let aliasesApplied = 0;
  for (const alias of aliases) {
    const implementationName = resolveSymfonyImplementationName(
      alias.implementationName,
      serviceIdToClass,
    );
    const bucket = classes.get(asciiLowerCase(simpleName(implementationName))) ?? [];
    const matches = bucket.filter(({ properties }) =>
      classMatchesName(properties.name, properties.qualifiedName, implementationName),
    );

    if (matches.length !== 1) continue;
    const node = matches[0];

    const base = node.properties[SYMFONY_DI_PROVIDER_PROPERTY];
    if (!isProviderMatch(base)) continue;

    const reason = `Symfony services.yaml alias ${alias.interfaceName} → ${implementationName}`;
    node.properties[SYMFONY_DI_PROVIDER_PROPERTY] = {
      ...base,
      providedTypeAliases: [...(base.providedTypeAliases ?? []), typeKey(alias.interfaceName)],
      preferenceByType: {
        ...base.preferenceByType,
        [typeKey(alias.interfaceName)]: reason,
      },
    };
    aliasesApplied++;
  }

  return { aliasesApplied, aliasesFound: aliases.length };
}

export const symfonyConfigPhase: PipelinePhase<SymfonyConfigOutput> = {
  name: 'symfonyConfig',
  deps: ['parse'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<SymfonyConfigOutput> {
    const { allPaths } = getPhaseOutput<ParseOutput>(deps, 'parse');
    const projects = await collectSymfonyProjects(
      ctx.repoPath,
      allPaths ?? [],
      ctx.options?.symfonyEnv,
    );
    const output = { aliasesApplied: 0, aliasesFound: 0 };
    if (![...projects.values()].some((project) => project.enabled)) return output;
    stampPhpDiMetadata(ctx, projects);
    for (const project of projects.values()) {
      if (!project.documents.length) continue;
      const counts = applyServiceAliases(project);
      output.aliasesFound += counts.aliasesFound;
      output.aliasesApplied += counts.aliasesApplied;
    }
    return output;
  },
};
