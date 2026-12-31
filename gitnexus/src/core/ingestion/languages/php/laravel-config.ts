/**
 * Phase: laravelConfig
 *
 * Discovers Laravel applications, registered service providers, and static
 * container bindings for the shared `di` phase.
 */
import path from 'node:path';
import { directoryOf } from '../../scope-resolution/utils/name-fallback-visibility.js';
import { SupportedLanguages, type GraphNode } from 'gitnexus-shared';
import { readSafeBounded } from '../../../group/extractors/fs-utils.js';
import { applicationRootResolver } from './application-root.js';
import { asciiLowerCase } from './qualified-function.js';
import type { PipelinePhase, PipelineContext, PhaseResult } from '../../pipeline-phases/types.js';
import { getPhaseOutput } from '../../pipeline-phases/types.js';
import type { ParseOutput } from '../../pipeline-phases/parse.js';
import { classMatchesName } from './symfony-config.js';
import { isProviderMatch } from '../../di-extractors/types.js';
import {
  LARAVEL_DI_BOUND_TYPES_PROPERTY,
  LARAVEL_DI_CONSTRUCTOR_ENABLED_PROPERTY,
  LARAVEL_DI_PROVIDER_PROPERTY,
  createPhpBindingProvider,
  mergePhpBindingProviderAlias,
} from './laravel.js';
import { defaultSymfonyProvider, SYMFONY_DI_PROVIDER_PROPERTY } from './symfony.js';
import {
  ILLUMINATE_SUPPORT_SERVICE_PROVIDER_FQN,
  classHasDirectRegisterMethod,
  classRegisterCallsParent,
  extractLaravelBindingsFromRegisteredProvider,
  extractLaravelPropertyUncertainAbstracts,
  finalizeLaravelBindingsAcrossProviders,
  parseRegisteredProvidersFromTree,
  providerDirectBaseFqn,
  type LaravelProviderBindingExtraction,
  type LaravelStaticBinding,
  type ParentRegisterCallKind,
} from './laravel-bindings.js';
import { normalizeSymfonyInjectionType } from './symfony.js';
import { getPhpParser } from './query.js';
import { ParseTimeoutError, parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { normalizeQualifiedName } from '../../utils/qualified-name.js';

const MAX_CONFIG_FILE_BYTES = 2 * 1024 * 1024;
const ARTISAN_MARKER = 'artisan';
const LARAVEL_PACKAGE = 'laravel/framework';

export interface LaravelConfigOutput {
  bindingsFound: number;
  bindingsApplied: number;
}

interface LaravelProject {
  enabled: boolean;
  registeredProviders: Set<string>;
  providerExtractions: LaravelProviderBindingExtraction[];
  bindings: LaravelStaticBinding[];
  classes: Map<string, GraphNode[]>;
}

function normalizeBindingKey(fqn: string): string {
  return asciiLowerCase(normalizeQualifiedName(fqn));
}

async function composerRequiresLaravel(repoPath: string): Promise<boolean> {
  const raw = await readSafeBounded(repoPath, 'composer.json', MAX_CONFIG_FILE_BYTES);
  if (raw === null) return false;
  try {
    const json = JSON.parse(raw) as {
      require?: Record<string, string>;
      'require-dev'?: Record<string, string>;
    };
    const packages = { ...json.require, ...json['require-dev'] };
    return Object.keys(packages).includes(LARAVEL_PACKAGE);
  } catch {
    return false;
  }
}

function parsePhpFile(source: string): ReturnType<typeof parseSourceSafe> | null {
  try {
    return parseSourceSafe(getPhpParser(), source);
  } catch (error) {
    if (error instanceof ParseTimeoutError) return null;
    throw error;
  }
}

async function readRegisteredProviders(
  repoPath: string,
  root: string,
  admitted: ReadonlySet<string>,
): Promise<Set<string>> {
  const providers = new Set<string>();
  const relCandidates = [
    path.posix.join(root, 'bootstrap/providers.php'),
    path.posix.join(root, 'config/app.php'),
  ];
  for (const rel of relCandidates) {
    const normalized = rel.replaceAll('\\', '/');
    if (!admitted.has(normalized)) continue;
    const raw = await readSafeBounded(repoPath, rel, MAX_CONFIG_FILE_BYTES);
    if (raw === null) continue;
    const tree = parsePhpFile(raw);
    if (tree === null) continue;
    for (const fqn of parseRegisteredProvidersFromTree(tree, rel)) {
      providers.add(normalizeBindingKey(fqn));
    }
  }
  return providers;
}

function isRegisteredServiceProvider(node: GraphNode, registered: Set<string>): boolean {
  const qn = node.properties.qualifiedName;
  const name = typeof qn === 'string' && qn.length > 0 ? normalizeBindingKey(qn) : '';
  return name.length > 0 && registered.has(name);
}

async function collectLaravelProjects(
  repoPath: string,
  allPaths: readonly string[],
): Promise<Map<string, LaravelProject>> {
  const pathSet = new Set(allPaths.map((p) => p.replaceAll('\\', '/')));
  const projects = new Map<string, LaravelProject>();
  const projectAt = (root: string): LaravelProject => {
    let project = projects.get(root);
    if (!project) {
      project = {
        enabled: false,
        registeredProviders: new Set(),
        providerExtractions: [],
        bindings: [],
        classes: new Map(),
      };
      projects.set(root, project);
    }
    return project;
  };
  for (const filePath of allPaths) {
    const relative = (
      path.isAbsolute(filePath) ? path.relative(repoPath, filePath) : filePath
    ).replaceAll('\\', '/');
    if (relative === 'composer.json' || relative.endsWith('/composer.json')) {
      projectAt(directoryOf(relative));
    }
  }
  for (const [root, project] of projects) {
    const artisanRel = root === '' ? ARTISAN_MARKER : `${root}/${ARTISAN_MARKER}`;
    if (!pathSet.has(artisanRel)) continue;
    if (!(await composerRequiresLaravel(path.join(repoPath, root)))) continue;
    project.enabled = true;
    project.registeredProviders = await readRegisteredProviders(repoPath, root, pathSet);
  }
  return projects;
}

function uniqueClassInApp(
  project: LaravelProject,
  implementationFqn: string,
): GraphNode | undefined {
  const wantKey = normalizeBindingKey(implementationFqn);
  const matches: GraphNode[] = [];
  for (const bucket of project.classes.values()) {
    for (const node of bucket) {
      const qn = node.properties.qualifiedName;
      if (typeof qn !== 'string' || qn.length === 0) continue;
      const nodeKey = normalizeBindingKey(normalizeQualifiedName(qn.replace(/^\\+/, '')));
      if (nodeKey !== wantKey) continue;
      if (!classMatchesName(node.properties.name, qn, implementationFqn)) continue;
      matches.push(node);
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

function applyBindings(
  project: LaravelProject,
  root: string,
): { found: number; applied: number; appliedBindings: LaravelStaticBinding[] } {
  const byAbstract = new Map<string, LaravelStaticBinding[]>();
  for (const binding of project.bindings) {
    const key = normalizeBindingKey(binding.abstractFqn);
    const list = byAbstract.get(key) ?? [];
    list.push(binding);
    byAbstract.set(key, list);
  }
  const appliedBindings: LaravelStaticBinding[] = [];
  for (const [, bindings] of byAbstract) {
    if (bindings.length !== 1) continue;
    const binding = bindings[0]!;
    const node = uniqueClassInApp(project, binding.implementationFqn);
    if (!node) continue;
    const existingLaravel = node.properties[LARAVEL_DI_PROVIDER_PROPERTY];
    const existingSymfony = node.properties[SYMFONY_DI_PROVIDER_PROPERTY];
    const base = isProviderMatch(existingLaravel)
      ? existingLaravel
      : isProviderMatch(existingSymfony)
        ? existingSymfony
        : defaultSymfonyProvider(node);
    if (!base) continue;
    const provider =
      isProviderMatch(existingLaravel) || isProviderMatch(existingSymfony)
        ? mergePhpBindingProviderAlias(base, binding.abstractFqn, binding.method)
        : createPhpBindingProvider(node, binding.abstractFqn, binding.method);
    if (!provider) continue;
    node.properties.diScope = root;
    node.properties[LARAVEL_DI_PROVIDER_PROPERTY] = provider;
    appliedBindings.push(binding);
  }
  return { found: project.bindings.length, applied: appliedBindings.length, appliedBindings };
}

function createCachedPhpReader(repoPath: string) {
  const sources = new Map<string, string | null>();
  const trees = new Map<string, ReturnType<typeof parsePhpFile>>();
  const baseFqns = new Map<string, string | null>();
  const directRegisterCache = new Map<string, boolean>();
  const parentRegisterCache = new Map<string, ParentRegisterCallKind>();

  async function readSource(filePath: string): Promise<string | null> {
    if (sources.has(filePath)) return sources.get(filePath) ?? null;
    const raw = await readSafeBounded(repoPath, filePath, MAX_CONFIG_FILE_BYTES);
    sources.set(filePath, raw);
    return raw;
  }

  function parseCached(filePath: string, source: string) {
    if (trees.has(filePath)) return trees.get(filePath) ?? null;
    const tree = parsePhpFile(source);
    trees.set(filePath, tree);
    return tree;
  }

  function directBaseFqn(filePath: string, source: string, classFqn: string): string | null {
    const key = `${filePath}\0${asciiLowerCase(classFqn)}`;
    if (baseFqns.has(key)) return baseFqns.get(key) ?? null;
    const tree = parseCached(filePath, source);
    const base = tree === null ? null : providerDirectBaseFqn(source, classFqn, () => tree);
    baseFqns.set(key, base);
    return base;
  }

  function hasDirectRegister(filePath: string, source: string, classFqn: string): boolean {
    const key = `${filePath}\0${asciiLowerCase(classFqn)}`;
    const cached = directRegisterCache.get(key);
    if (cached !== undefined) return cached;
    const tree = parseCached(filePath, source);
    const has = tree === null ? false : classHasDirectRegisterMethod(source, classFqn, () => tree);
    directRegisterCache.set(key, has);
    return has;
  }

  function registerCallsParent(
    filePath: string,
    source: string,
    classFqn: string,
  ): ParentRegisterCallKind {
    const key = `${filePath}\0${asciiLowerCase(classFqn)}`;
    const cached = parentRegisterCache.get(key);
    if (cached !== undefined) return cached;
    const tree = parseCached(filePath, source);
    const kind = tree === null ? 'none' : classRegisterCallsParent(source, classFqn, () => tree);
    parentRegisterCache.set(key, kind);
    return kind;
  }

  return { readSource, parseCached, directBaseFqn, hasDirectRegister, registerCallsParent };
}

const ILLUMINATE_PROVIDER_KEY = asciiLowerCase(ILLUMINATE_SUPPORT_SERVICE_PROVIDER_FQN);

interface ProviderRegisterTarget {
  readonly filePath: string;
  readonly fqn: string;
}

interface ProviderRegisterChainEntry {
  readonly target: ProviderRegisterTarget;
  readonly conditional: boolean;
}

interface ProviderInheritanceMemoEntry {
  readonly verified: boolean;
  readonly registerChain: readonly ProviderRegisterChainEntry[];
  readonly propertyOwners: readonly ProviderRegisterTarget[];
}

async function resolveRegisteredProviderInApp(
  project: LaravelProject,
  startFilePath: string,
  startFqn: string,
  reader: ReturnType<typeof createCachedPhpReader>,
  memo: Map<string, ProviderInheritanceMemoEntry>,
): Promise<ProviderInheritanceMemoEntry> {
  const visited = new Set<string>();
  const pathNodes: Array<{
    readonly key: string;
    readonly filePath: string;
    readonly fqn: string;
    readonly hasDirectRegister: boolean;
    readonly parentCall: ParentRegisterCallKind;
  }> = [];
  let currentFilePath = startFilePath;
  let currentFqn = startFqn;
  let verified = false;
  let tailChain: readonly ProviderRegisterChainEntry[] = [];
  let tailPropertyOwners: readonly ProviderRegisterTarget[] = [];

  while (true) {
    const key = `${currentFilePath}\0${normalizeBindingKey(currentFqn)}`;
    const cached = memo.get(key);
    if (cached !== undefined) {
      verified = cached.verified;
      tailChain = cached.registerChain;
      tailPropertyOwners = cached.propertyOwners;
      break;
    }
    if (visited.has(key)) {
      verified = false;
      break;
    }
    visited.add(key);

    const raw = await reader.readSource(currentFilePath);
    if (raw === null) {
      verified = false;
      break;
    }
    const hasDirectRegister = reader.hasDirectRegister(currentFilePath, raw, currentFqn);
    const parentCall = hasDirectRegister
      ? reader.registerCallsParent(currentFilePath, raw, currentFqn)
      : 'none';
    pathNodes.push({
      key,
      filePath: currentFilePath,
      fqn: currentFqn,
      hasDirectRegister,
      parentCall,
    });

    const base = reader.directBaseFqn(currentFilePath, raw, currentFqn);
    if (base === null) {
      verified = false;
      break;
    }
    if (normalizeBindingKey(base) === ILLUMINATE_PROVIDER_KEY) {
      verified = true;
      break;
    }
    const parentNode = uniqueClassInApp(project, base);
    const parentFile = parentNode?.properties.filePath;
    if (typeof parentFile !== 'string') {
      verified = false;
      break;
    }
    currentFilePath = parentFile;
    currentFqn = base;
  }

  if (!verified) {
    const failed: ProviderInheritanceMemoEntry = {
      verified: false,
      registerChain: [],
      propertyOwners: [],
    };
    for (const node of pathNodes) memo.set(node.key, failed);
    return failed;
  }

  let chain = tailChain;
  let propertyOwners = tailPropertyOwners;
  for (let i = pathNodes.length - 1; i >= 0; i--) {
    const node = pathNodes[i]!;
    const target: ProviderRegisterTarget = { filePath: node.filePath, fqn: node.fqn };
    propertyOwners = [target, ...propertyOwners];
    if (node.hasDirectRegister) {
      const selfEntry: ProviderRegisterChainEntry = {
        target,
        conditional: false,
      };
      if (node.parentCall === 'unconditional') {
        chain = [selfEntry, ...chain];
      } else if (node.parentCall === 'conditional') {
        chain = [selfEntry, ...chain.map((entry) => ({ ...entry, conditional: true }))];
      } else {
        chain = [selfEntry];
      }
    }
    memo.set(node.key, { verified: true, registerChain: chain, propertyOwners });
  }
  const first = pathNodes[0];
  return first
    ? (memo.get(first.key) ?? { verified: true, registerChain: chain, propertyOwners })
    : { verified: true, registerChain: chain, propertyOwners };
}

export async function loadLaravelBindingsForProvider(
  repoPath: string,
  filePath: string,
  providerFqn: string,
): Promise<LaravelProviderBindingExtraction> {
  const raw = await readSafeBounded(repoPath, filePath, MAX_CONFIG_FILE_BYTES);
  if (raw === null) return { bindings: [], uncertainAbstracts: new Set() };
  const tree = parsePhpFile(raw);
  if (tree === null) return { bindings: [], uncertainAbstracts: new Set() };
  return extractLaravelBindingsFromRegisteredProvider(raw, filePath, providerFqn, () => tree);
}

export const laravelConfigPhase: PipelinePhase<LaravelConfigOutput> = {
  name: 'laravelConfig',
  deps: ['parse', 'scopeResolution', 'symfonyConfig'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<LaravelConfigOutput> {
    const { allPaths } = getPhaseOutput<ParseOutput>(deps, 'parse');
    const projects = await collectLaravelProjects(ctx.repoPath, allPaths ?? []);
    const output = { bindingsFound: 0, bindingsApplied: 0 };
    if (![...projects.values()].some((p) => p.enabled)) return output;

    const rootOf = applicationRootResolver((dir) => projects.has(dir));
    const providerClassIds = new Map<string, string>();
    const reader = createCachedPhpReader(ctx.repoPath);
    const inheritanceMemoByApp = new Map<string, Map<string, ProviderInheritanceMemoEntry>>();
    const extractedOwnersByApp = new Map<string, Set<string>>();
    const extractedPropertyOwnersByApp = new Map<string, Set<string>>();

    ctx.graph.forEachNode((node) => {
      if (node.properties.language !== SupportedLanguages.PHP) return;
      if (node.label !== 'Class') return;
      const root = rootOf(node.properties.filePath);
      if (root === null) return;
      const project = projects.get(root);
      if (!project?.enabled) return;
      const key = asciiLowerCase(node.properties.name);
      const bucket = project.classes.get(key) ?? [];
      bucket.push(node);
      project.classes.set(key, bucket);
      if (isRegisteredServiceProvider(node, project.registeredProviders)) {
        providerClassIds.set(node.id, root);
      }
    });

    for (const [classId, root] of providerClassIds) {
      const providerNode = ctx.graph.getNode(classId);
      const filePath = providerNode?.properties.filePath;
      if (typeof filePath !== 'string') continue;
      const qn = providerNode.properties.qualifiedName;
      if (typeof qn !== 'string' || qn.length === 0) continue;
      const providerFqn = normalizeQualifiedName(qn.replace(/^\\+/, ''));
      const project = projects.get(root);
      if (!project) continue;
      let memo = inheritanceMemoByApp.get(root);
      if (!memo) {
        memo = new Map();
        inheritanceMemoByApp.set(root, memo);
      }
      const resolved = await resolveRegisteredProviderInApp(
        project,
        filePath,
        providerFqn,
        reader,
        memo,
      );
      if (!resolved.verified) continue;
      let extractedPropertyOwners = extractedPropertyOwnersByApp.get(root);
      if (!extractedPropertyOwners) {
        extractedPropertyOwners = new Set();
        extractedPropertyOwnersByApp.set(root, extractedPropertyOwners);
      }
      for (const owner of resolved.propertyOwners) {
        const propOwnerKey = `${owner.filePath}\0${normalizeBindingKey(owner.fqn)}`;
        if (extractedPropertyOwners.has(propOwnerKey)) continue;
        extractedPropertyOwners.add(propOwnerKey);
        const ownerRaw = await reader.readSource(owner.filePath);
        if (ownerRaw === null) continue;
        const ownerTree = reader.parseCached(owner.filePath, ownerRaw);
        if (ownerTree === null) continue;
        const propUncertain = extractLaravelPropertyUncertainAbstracts(
          ownerRaw,
          owner.fqn,
          () => ownerTree,
        );
        if (propUncertain.size > 0) {
          project.providerExtractions.push({ bindings: [], uncertainAbstracts: propUncertain });
        }
      }
      if (resolved.registerChain.length === 0) continue;
      let extractedOwners = extractedOwnersByApp.get(root);
      if (!extractedOwners) {
        extractedOwners = new Set();
        extractedOwnersByApp.set(root, extractedOwners);
      }
      for (const entry of resolved.registerChain) {
        const ownerKey = `${entry.target.filePath}\0${normalizeBindingKey(entry.target.fqn)}\0${entry.conditional ? 'cond' : 'direct'}`;
        if (extractedOwners.has(ownerKey)) continue;
        extractedOwners.add(ownerKey);

        const ownerRaw = await reader.readSource(entry.target.filePath);
        if (ownerRaw === null) continue;
        const ownerFilePath = entry.target.filePath;
        const ownerFqn = entry.target.fqn;
        const ownerTree = reader.parseCached(ownerFilePath, ownerRaw);
        if (ownerTree === null) continue;
        const extraction = extractLaravelBindingsFromRegisteredProvider(
          ownerRaw,
          ownerFilePath,
          ownerFqn,
          () => ownerTree,
          { verifiedServiceProvider: true },
        );
        if (entry.conditional) {
          const poisoned = new Set(extraction.uncertainAbstracts);
          for (const binding of extraction.bindings) {
            poisoned.add(normalizeBindingKey(binding.abstractFqn));
          }
          project.providerExtractions.push({ bindings: [], uncertainAbstracts: poisoned });
        } else {
          project.providerExtractions.push(extraction);
        }
      }
    }

    const bindingsByApp = new Map<string, Map<string, string>>();
    for (const [root, project] of projects) {
      if (!project.enabled) continue;
      project.bindings = finalizeLaravelBindingsAcrossProviders(project.providerExtractions);
      const counts = applyBindings(project, root);
      const map = new Map<string, string>();
      for (const binding of counts.appliedBindings) {
        const abstractKey = normalizeBindingKey(binding.abstractFqn);
        map.set(abstractKey, binding.abstractFqn);
      }
      bindingsByApp.set(root, map);
      output.bindingsFound += counts.found;
      output.bindingsApplied += counts.applied;
    }

    for (const { sourceId, targetId } of ctx.graph.iterRelationshipsByType('HAS_METHOD')) {
      const owner = ctx.graph.getNode(sourceId);
      const method = ctx.graph.getNode(targetId);
      if (owner?.properties.language !== SupportedLanguages.PHP) continue;
      if (method?.properties.name.toLowerCase() !== '__construct') continue;
      const root = rootOf(owner.properties.filePath);
      if (root === null) continue;
      if (!projects.get(root)?.enabled) continue;
      const boundTypes = bindingsByApp.get(root);
      if (!boundTypes || boundTypes.size === 0) continue;
      const parameters =
        method.properties.symfonyParameterTypes ?? method.properties.parameterTypes;
      if (!Array.isArray(parameters)) continue;
      const resolved: string[] = [];
      for (const raw of parameters) {
        if (typeof raw !== 'string') continue;
        const paramFqn = normalizeSymfonyInjectionType(raw);
        if (paramFqn === null) continue;
        const abstract = boundTypes.get(normalizeBindingKey(paramFqn));
        if (abstract !== undefined) resolved.push(abstract);
      }
      if (resolved.length === 0) continue;
      method.properties.diScope = root;
      method.properties[LARAVEL_DI_CONSTRUCTOR_ENABLED_PROPERTY] = true;
      method.properties[LARAVEL_DI_BOUND_TYPES_PROPERTY] = resolved;
    }

    return output;
  },
};
