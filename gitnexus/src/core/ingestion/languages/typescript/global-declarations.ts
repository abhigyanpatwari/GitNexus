import path from 'node:path';
import { compareCodeUnits } from '../../../../lib/utils.js';
import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import { lookupLexicalName, makeScopeId } from 'gitnexus-shared';
import type {
  BindingRef,
  ParsedFile,
  Range,
  ReferenceSite,
  Scope,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import {
  claimedClassValue,
  lookupNameClaim,
  moduleScopeIdOf,
} from '../../scope-resolution/scope/walkers.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { declarationScope } from './module-kind.js';
import {
  declaredNamespaceValue,
  namespaceExportsForBindings,
  namespaceFamilyOwner,
  publishedImportMember,
  registerNamespaceFamily,
  registerNamespaceAlias,
} from '../../scope-resolution/scope/published-namespace-member.js';
import { selectionOf, tsconfigFor, type TsconfigScope } from './tsconfig.js';
import {
  effectivePrograms,
  hasRetainedCompanions,
  mappedDeclarationTargets,
  projectFileSelections,
  selectProjectRoots,
  type ProjectSelections,
} from './declaration-companions.js';
import {
  isProjectModule,
  topLevelDeclarationsAreProgramGlobal,
  type ModuleConfig,
} from './module-exports.js';
import { NODE_TS_EXTENSIONS, NODE_TYPE_EXTENSIONS } from './file-candidates.js';
import { owningPackage, type NodeWorkspacePackages } from './workspace-packages.js';

// Declaration binding receives both indexes. Either can be null outside a configured project.
type Projects = Required<ModuleConfig>;
const projectsByFiles = new WeakMap<
  readonly ParsedFile[],
  { config: Projects | undefined; globals: boolean }
>();
// TypeScript 7 enables strict checking by default. Keep only files for which
// resolution can differ, using the same program membership as global names.
export type CallNullMode = 'loose' | 'strict' | 'exact';
const singleMode: Record<CallNullMode, readonly CallNullMode[]> = {
  loose: ['loose'],
  strict: ['strict'],
  exact: ['exact'],
};
const nullModesByScopeTree = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  Map<string, readonly CallNullMode[]>
>();

const implicitIndexFiles = new WeakMap<ScopeResolutionIndexes['scopeTree'], Set<string>>();
const possibleEmbeddedArrayExtensions = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  Set<string>
>();
function acceptsImplicitAny(project: TsconfigScope | string): boolean {
  return typeof project !== 'string' && !(project.noImplicitAny ?? project.strict ?? true);
}

/** A permissive program may read an undeclared property with result type `any`. */
export function allowsImplicitIndex(scope: ScopeId, indexes: ScopeResolutionIndexes): boolean {
  return allowsImplicitAny(indexes.scopeTree.getScope(scope)?.filePath ?? '', indexes);
}

export function allowsImplicitAny(file: string, indexes: ScopeResolutionIndexes): boolean {
  return implicitIndexFiles.get(indexes.scopeTree)?.has(file) ?? false;
}

/** Preserve the code-unit order of the serialized IDs, including numeric program indices. */
export function compareGlobalProjectIds(
  left: string | number | undefined,
  right: string | number | undefined,
): number {
  return compareCodeUnits(String(left), String(right));
}

function projectNullMode(project: TsconfigScope | string): CallNullMode {
  if (typeof project === 'string') return 'strict';
  if (!(project.strictNullChecks ?? project.strict ?? true)) return 'loose';
  return project.exactOptionalPropertyTypes ? 'exact' : 'strict';
}

export function callNullModes(
  site: Pick<ReferenceSite, 'inScope'>,
  indexes: ScopeResolutionIndexes,
) {
  const overrides = nullModesByScopeTree.get(indexes.scopeTree);
  return (
    overrides?.get(indexes.scopeTree.getScope(site.inScope)?.filePath ?? '') ?? singleMode.strict
  );
}

/** Strict-null consumers need agreement independent of exact optional property checking. */
export function callStrictNullChecks(
  site: Pick<ReferenceSite, 'inScope'>,
  indexes: ScopeResolutionIndexes,
): boolean | 'mixed' {
  const modes = callNullModes(site, indexes);
  if (!modes.includes('loose')) return true;
  return modes.length === 1 ? false : 'mixed';
}

const visibleGlobals = new WeakMap<ParsedFile, ReadonlyMap<string, readonly BindingRef[]>>();

// JavaScript's import closure can omit declarations that apply to the whole
// program. Keep their namespace names only, never a target for dispatch.
type AmbientLookup = (scope: Scope, name: string) => boolean;
const ambientNamespaces = new WeakMap<
  ScopeResolutionIndexes['scopeTree'] | SemanticModel,
  AmbientLookup
>();

export function shareAmbientNamespaces(indexes: ScopeResolutionIndexes, model?: SemanticModel) {
  if (!model) return;
  const names = ambientNamespaces.get(indexes.scopeTree);
  if (names) ambientNamespaces.set(model, names);
  else ambientNamespaces.delete(model);
}

/** The JS provider can see ambient declarations from the TS project only via the shared model. */
export function inheritAmbientNamespaces(indexes: ScopeResolutionIndexes, model?: SemanticModel) {
  const names = model && ambientNamespaces.get(model);
  if (names) ambientNamespaces.set(indexes.scopeTree, names);
}

export function hasAmbientNamespace(
  model: SemanticModel | ScopeResolutionIndexes['scopeTree'],
  scope: Scope | undefined,
  name: string,
) {
  return !scope || ambientNamespaces.get(model)?.(scope, name) === true;
}

/** Keep a single project table when each importer shadows a different name. */
class UnshadowedGlobals implements ReadonlyMap<string, BindingRef[]> {
  constructor(
    readonly globals: ReadonlyMap<string, BindingRef[]>,
    private readonly shadowed: ReadonlySet<string>,
  ) {}
  get size() {
    return this.globals.size - this.shadowed.size;
  }
  has(name: string) {
    return !this.shadowed.has(name) && this.globals.has(name);
  }
  get(name: string) {
    return this.shadowed.has(name) ? undefined : this.globals.get(name);
  }
  *entries() {
    for (const entry of this.globals) if (!this.shadowed.has(entry[0])) yield entry;
  }
  *keys() {
    for (const [name] of this.entries()) yield name;
  }
  *values() {
    for (const [, refs] of this.entries()) yield refs;
  }
  [Symbol.iterator]() {
    return this.entries();
  }
  forEach(
    callback: (value: BindingRef[], key: string, map: ReadonlyMap<string, BindingRef[]>) => void,
    thisArg?: unknown,
  ) {
    for (const [name, refs] of this) callback.call(thisArg, refs, name, this);
  }
}

/** Candidate spellings may include a shadowed global. Resolution still uses the importer's view. */
export function overloadNameTable(bindings: ReadonlyMap<string, readonly BindingRef[]>) {
  return bindings instanceof UnshadowedGlobals ? bindings.globals : bindings;
}

/** Only declarations visible to this project's module can extend either
 * side of the built-in array. A local type with the same name is unrelated. */
export function* globalArrayMembers(
  module: ScopeId,
  name: 'Array' | 'ReadonlyArray' | 'ArrayConstructor',
  indexes: ScopeResolutionIndexes,
) {
  for (const namespace of indexes.accessibleNamespacesByScope.get(module) ?? []) {
    const table = indexes.namespaceFqnBindings.get(namespace);
    if (!table) continue;
    for (const { def } of overloadNameTable(table).get(name) ?? [])
      if (def.type === 'Interface') yield def;
  }
}

/** Array shorthand uses the global Array even when a module declares its own Array. */
export function projectAugmentsArray(scope: ScopeId, indexes: ScopeResolutionIndexes): boolean {
  if (
    possibleEmbeddedArrayExtensions
      .get(indexes.scopeTree)
      ?.has(indexes.scopeTree.getScope(scope)?.filePath ?? '')
  )
    return true;
  const module = moduleScopeIdOf(scope, indexes);
  return !module || !globalArrayMembers(module, 'Array', indexes).next().done;
}

export const projectNameFallback: ScopeResolver['isGlobalNameFallbackPlausible'] = ({
  callerParsed,
  candidate,
  site,
}) =>
  candidate.filePath === callerParsed.filePath ||
  !!visibleGlobals
    .get(callerParsed)
    ?.get(site?.name ?? candidate.qualifiedName ?? '')
    ?.some((ref) => ref.def.nodeId === candidate.nodeId);

export function classValue(
  scope: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
  position?: TypeRef['lookupPosition'],
) {
  const claim = lookupNameClaim(scope, name, scopes, { purpose: 'value', position });
  return claimedClassValue(claim, name, scopes);
}

export function rememberDeclarationProjects(
  files: readonly ParsedFile[],
  config: Projects | undefined,
) {
  const globals =
    config?.tsconfigs?.scopes.some(
      (scope) =>
        projectNullMode(scope) !== 'strict' || acceptsImplicitAny(scope) || checksIndexes(scope),
    ) ||
    files.some((file) => {
      const scope = declarationScope(file.captureSideChannel);
      return scope && (scope.globalNames.length || scope.scriptNames?.length);
    });
  projectsByFiles.set(files, { config, globals });
}

/** Different programs may assign different source orders to the same methods. */
export function singleRootProgram(files: readonly ParsedFile[]) {
  const scopes = projectsByFiles.get(files)?.config?.tsconfigs?.scopes;
  if (scopes?.length === 1 && !scopes[0].dir) return scopes[0];
}

/** A path directive names a file. Only extensionless paths get probes.
 * The compiler never tries package entries, an index, or JS-to-TS substitution. */
export function referencePath(
  file: string,
  reference: string,
  paths: Pick<ReadonlySet<string>, 'has'>,
  project?: TsconfigScope,
) {
  if (!reference || /^(?:[/\\]|[a-z]:)/i.test(reference)) return;
  const target = path.posix.join(path.posix.dirname(file), reference.replaceAll('\\', '/'));
  const allowJs = project?.allowJs ?? project?.checkJs;
  if (path.posix.basename(target).includes('.')) {
    if (allowJs === false && /\.[cm]?jsx?$/i.test(target)) return;
    return paths.has(target) ? target : undefined;
  }
  for (const extension of allowJs ? NODE_TS_EXTENSIONS : NODE_TYPE_EXTENSIONS) {
    const candidate = target + extension;
    if (paths.has(candidate)) return candidate;
  }
}

type GlobalProject = TsconfigScope | string;
type ProjectRoots = Map<GlobalProject, Set<ParsedFile>>;

function addMember<K, V>(groups: Map<K, Set<V>>, key: K, member: V) {
  const group = groups.get(key);
  if (group) group.add(member);
  else groups.set(key, new Set([member]));
}

function indexProjectRoots(
  project: TsconfigScope,
  byPath: ReadonlyMap<string, ParsedFile>,
  roots: ProjectRoots,
) {
  for (const name of project.files ?? []) {
    const file = byPath.get(name);
    if (file) addMember(roots, project, file);
  }
}

function selectFileProjects(
  file: ParsedFile,
  owner: GlobalProject,
  roots: ProjectRoots,
  selections: ProjectSelections,
  byPath: ReadonlyMap<string, ParsedFile>,
) {
  if (typeof owner === 'string') addMember(roots, owner, file);
  for (const project of selectProjectRoots(file.filePath, selections, byPath))
    addMember(roots, project, file);
}

function includeDependencies(
  file: ParsedFile,
  members: Set<ParsedFile>,
  byPath: ReadonlyMap<string, ParsedFile>,
  indexes: ScopeResolutionIndexes,
  project: GlobalProject,
) {
  indexes.imports.forEachTarget(file.moduleScope, (target) => {
    const dependency = byPath.get(target);
    if (dependency) members.add(dependency);
  });
  for (const reference of declarationScope(file.captureSideChannel)?.referencePaths ?? []) {
    const path = referencePath(
      file.filePath,
      reference,
      byPath,
      typeof project === 'string' ? undefined : project,
    );
    const target = path && byPath.get(path);
    if (target) members.add(target);
  }
}

/** Explicit file entries and transitive imports stay in a project even when an exclude matches. */
function projectMembers(
  files: readonly ParsedFile[],
  config: Projects | undefined,
  indexes: ScopeResolutionIndexes,
  projectOf: (file: ParsedFile) => GlobalProject,
) {
  const scopes = effectivePrograms(config?.tsconfigs);
  if (
    !scopes.length ||
    (scopes.length === 1 &&
      !scopes[0].dir &&
      !scopes[0].files &&
      !scopes[0].include &&
      !scopes[0].exclude &&
      !hasRetainedCompanions(config?.tsconfigs) &&
      mappedDeclarationTargets(scopes[0]).next().done)
  )
    return;
  const byPath = new Map(files.map((file) => [file.filePath, file]));
  const roots: ProjectRoots = new Map();
  const selections = projectFileSelections(scopes);
  for (const project of scopes) indexProjectRoots(project, byPath, roots);
  for (const file of files) selectFileProjects(file, projectOf(file), roots, selections, byPath);

  const membership = new Map<ParsedFile, Set<GlobalProject>>();
  for (const [project, members] of roots) {
    const followImports = typeof project === 'string' || !project.noResolve;
    for (const file of members) {
      addMember(membership, file, project);
      if (followImports && members.size < files.length)
        includeDependencies(file, members, byPath, indexes, project);
    }
  }
  return membership;
}

type GlobalTable = Map<string, BindingRef[]>;
type DeclarationScope = NonNullable<ReturnType<typeof declarationScope>>;

function declarationPositions(
  scope: DeclarationScope,
  filePath: string,
  project: GlobalProject,
  packages?: NodeWorkspacePackages | null,
) {
  if (!scope.scriptNames) return scope.globalNames;
  const config = typeof project === 'string' ? null : project;
  return isProjectModule(filePath, scope.containsJsx === true, config, packages)
    ? scope.globalNames
    : scope.scriptNames;
}

export function visiblePrograms(
  owner: GlobalProject,
  projects: ReadonlySet<GlobalProject> | undefined,
  standalone: ReadonlySet<TsconfigScope>,
): GlobalProject[] {
  if (!projects) return [owner];
  const visible = [...projects];
  if (visible.length < 2) return visible;
  // An imported file belongs to its including programs, even outside every config directory.
  const configured = visible.filter((project) => typeof project !== 'string');
  if (!configured.length) return visible;
  const primary = configured.filter((project) => !standalone.has(project));
  return primary.length ? primary : configured;
}

// A checked read of an open numeric slot can supply undefined. Keep the
// consumer's project policy independent of the declaring array or tuple.
type IndexChecks = Map<string, true | 'mixed'>;
const checkedIndexFiles = new WeakMap<ScopeResolutionIndexes['scopeTree'], IndexChecks>();

function checksIndexes(project: GlobalProject) {
  return (
    typeof project !== 'string' &&
    project.noUncheckedIndexedAccess === true &&
    projectNullMode(project) !== 'loose'
  );
}

function checkedIndexOverrides(indexes: ScopeResolutionIndexes, config: Projects | undefined) {
  if (!config?.tsconfigs?.scopes.some(checksIndexes)) {
    checkedIndexFiles.delete(indexes.scopeTree);
    return;
  }
  const files: IndexChecks = new Map();
  checkedIndexFiles.set(indexes.scopeTree, files);
  return files;
}

function recordIndexOptions(
  file: string,
  projects: readonly GlobalProject[],
  checked: IndexChecks | undefined,
  permissive: Set<string>,
) {
  if (checked && projects.some(checksIndexes))
    checked.set(file, projects.every(checksIndexes) ? true : 'mixed');
  if (projects.some(acceptsImplicitAny)) permissive.add(file);
}

export function checksIndexedReads(scope: ScopeId, indexes: ScopeResolutionIndexes) {
  return (
    checkedIndexFiles
      .get(indexes.scopeTree)
      ?.get(indexes.scopeTree.getScope(scope)?.filePath ?? '') ?? false
  );
}

function projectNullOverrides(indexes: ScopeResolutionIndexes, config: Projects | undefined) {
  if (!config?.tsconfigs?.scopes.some((scope) => projectNullMode(scope) !== 'strict')) {
    nullModesByScopeTree.delete(indexes.scopeTree);
    return undefined;
  }
  const modes = new Map<string, readonly CallNullMode[]>();
  nullModesByScopeTree.set(indexes.scopeTree, modes);
  return modes;
}

/** A checked script uses its host's null mode even when no ambient type
 * names are visible. Keep the same program ownership for script lookups.
 */
export function indexScriptNullModes(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  config: Projects | undefined,
) {
  const modes = projectNullOverrides(indexes, config);
  if (!modes) return;
  const programs = declarationPrograms(files, indexes, config);
  const { membership, projectOf, standalone } = programs;
  for (const file of files) {
    const members = membership?.get(file);
    if (membership && !members) continue;
    recordProjectNullModes(
      file.filePath,
      visiblePrograms(projectOf(file), members, standalone),
      modes,
    );
  }
  return programs;
}

function recordProjectNullModes(
  filePath: string,
  projects: readonly GlobalProject[],
  modes: Map<string, readonly CallNullMode[]>,
) {
  const first = projectNullMode(projects[0]);
  if (projects.some((project) => projectNullMode(project) !== first)) {
    modes.set(filePath, [...new Set(projects.map(projectNullMode))]);
  } else if (first !== 'strict') {
    modes.set(filePath, singleMode[first]);
  }
}

class GlobalBindings {
  readonly ambientNames = new Map<GlobalProject, Set<string>>();
  private readonly globals = new Map<GlobalProject, GlobalTable>();
  private readonly declaredNamespaces = new Map<ParsedFile, Set<SymbolDefinition>>();
  private readonly definitionsByBucket = new WeakMap<
    readonly BindingRef[],
    Set<SymbolDefinition>
  >();
  private readonly agreedByProjects = new Map<string, GlobalTable>();
  private readonly namespaces: Map<string, ReadonlyMap<string, BindingRef[]>>;
  private readonly accessible: Map<ScopeId, readonly string[]>;

  constructor(
    private readonly indexes: ScopeResolutionIndexes,
    private readonly programIds: ReadonlyMap<TsconfigScope, number>,
    private readonly packages?: NodeWorkspacePackages | null,
  ) {
    this.namespaces = indexes.namespaceFqnBindings as typeof this.namespaces;
    this.accessible = indexes.accessibleNamespacesByScope as typeof this.accessible;
  }

  collect(
    file: ParsedFile,
    membership: ReturnType<typeof projectMembers>,
    projectOf: (file: ParsedFile) => GlobalProject,
  ) {
    const scope = declarationScope(file.captureSideChannel);
    if (!scope) return;
    const projects = membership ? membership.get(file) : [projectOf(file)];
    for (const project of projects ?? []) {
      const names = declarationPositions(scope, file.filePath, project, this.packages);
      if (names.length) this.addDeclarations(file, project, new Set(names));
    }
  }

  private addDeclarations(
    file: ParsedFile,
    project: GlobalProject,
    positions: ReadonlySet<string>,
  ) {
    let symbols = this.globals.get(project);
    if (!symbols) {
      symbols = new Map();
      this.globals.set(project, symbols);
    }
    for (const def of file.localDefs) {
      const { nameRange, qualifiedName } = def;
      if (
        !nameRange ||
        !qualifiedName ||
        !positions.has(`${nameRange.startLine}:${nameRange.startCol}`)
      )
        continue;
      const refs = symbols.get(qualifiedName) ?? [];
      refs.push({ def, origin: 'namespace' });
      symbols.set(qualifiedName, refs);
      if (def.type === 'Namespace') {
        addMember(this.declaredNamespaces, file, def);
        addMember(this.ambientNames, project, qualifiedName);
      }
    }
  }

  private definitions(refs: readonly BindingRef[]) {
    let result = this.definitionsByBucket.get(refs);
    if (!result) {
      result = new Set(refs.map((ref) => ref.def));
      this.definitionsByBucket.set(refs, result);
    }
    return result;
  }

  private sharedGlobals(
    projectKey: string,
    projects: readonly GlobalProject[],
    symbols: GlobalTable,
  ) {
    const cached = this.agreedByProjects.get(projectKey);
    if (cached) return cached;
    if (projects.length < 2) return symbols;
    // A shared dependency without its own project only has a unique binding
    // when its including programs agree on the declarations.
    const others = projects.slice(1);
    const shared = new Map(
      [...symbols].filter(([name, refs]) =>
        others.every((project) => {
          const other = this.globals.get(project)?.get(name);
          return (
            other?.length === refs.length &&
            refs.every((ref) => this.definitions(other).has(ref.def))
          );
        }),
      ),
    );
    this.agreedByProjects.set(projectKey, shared);
    return shared;
  }

  private namespaceFor(file: ParsedFile, projects: readonly GlobalProject[], symbols: GlobalTable) {
    // An explicit import owns its local spelling even when its target is not a module.
    const shadowed = new Set<string>();
    for (const entry of file.parsedImports) {
      if ('localName' in entry && symbols.has(entry.localName)) shadowed.add(entry.localName);
    }
    const projectKey = JSON.stringify(
      projects
        .map((project) => (typeof project === 'string' ? project : this.programIds.get(project)))
        .sort(compareGlobalProjectIds),
    );
    const namespace = JSON.stringify([
      'typescript-global',
      projectKey,
      [...shadowed].sort(compareCodeUnits),
    ]);
    if (!this.namespaces.has(namespace)) {
      const shared = this.sharedGlobals(projectKey, projects, symbols);
      for (const name of shadowed) if (!shared.has(name)) shadowed.delete(name);
      this.namespaces.set(
        namespace,
        shadowed.size ? new UnshadowedGlobals(shared, shadowed) : shared,
      );
    }
    return namespace;
  }

  publish(file: ParsedFile, projects: readonly GlobalProject[]) {
    const symbols = this.globals.get(projects[0]);
    if (!symbols?.size) return;
    const namespace = this.namespaceFor(file, projects, symbols);
    this.accessible.set(file.moduleScope, [
      ...(this.accessible.get(file.moduleScope) ?? []),
      namespace,
    ]);
    const visible = this.namespaces.get(namespace)!;
    visibleGlobals.set(file, visible);
    for (const def of this.declaredNamespaces.get(file) ?? []) {
      if (!def.declarationRange || !def.qualifiedName) continue;
      const siblings = visible.get(def.qualifiedName);
      if (!siblings || siblings.length < 2 || !this.definitions(siblings).has(def)) continue;
      const name = JSON.stringify([namespace, def.qualifiedName]);
      if (!this.namespaces.has(name))
        this.namespaces.set(name, namespaceExportsForBindings(siblings, this.indexes));
      const scope = makeScopeId({
        filePath: file.filePath,
        range: def.declarationRange,
        kind: 'Namespace',
      });
      this.accessible.set(scope, [...(this.accessible.get(scope) ?? []), name]);
    }
  }
}

export function declarationPrograms(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  config: Projects | undefined,
) {
  const projectOf = (file: Pick<ParsedFile, 'filePath'>) =>
    tsconfigFor(config?.tsconfigs ?? null, file.filePath) ??
    owningPackage(file.filePath, config?.nodeWorkspacePackages)?.dir ??
    '';
  const membership = projectMembers(files, config, indexes, projectOf);
  const standalone = new Set(config?.tsconfigs?.standalonePrograms);
  return { projectOf, membership, standalone };
}

/** A script can be included in several programs with different module settings. */
export const createGlobalReceiverLookup: ScopeResolver['createGlobalReceiverLookup'] = (
  files,
  indexes,
  resolutionConfig,
) => {
  const config = resolutionConfig as Projects | undefined;
  const byName = new Map<string, Set<GlobalProject>>();
  let programs: ReturnType<typeof declarationPrograms> | undefined;
  let scripts: ParsedFile[] | undefined;

  function declaringProjects(name: string) {
    const declared = new Set<GlobalProject>();
    scripts ??= files.filter(
      (file) => declarationScope(file.captureSideChannel)?.scriptUnlessConfigured,
    );
    for (const file of scripts) {
      // Only the file's own declarations count. An augmented lookup could
      // republish a different script's globals into every including program.
      const claim = lookupLexicalName(file.moduleScope, name, { scopes: indexes.scopeTree });
      if (claim.status === 'absent') continue;
      programs ??= declarationPrograms(files, indexes, config);
      const { membership, projectOf } = programs;
      const members = membership ? membership.get(file) : [projectOf(file)];
      for (const project of members ?? []) {
        const scope = typeof project === 'string' ? null : project;
        if (topLevelDeclarationsAreProgramGlobal(file, config, scope)) declared.add(project);
      }
    }
    return declared;
  }

  return (caller, name) => {
    let declared = byName.get(name);
    if (!declared) {
      declared = declaringProjects(name);
      byName.set(name, declared);
    }
    if (!programs || !declared.size) return false;
    const members = programs.membership?.get(caller);
    if (programs.membership && !members) return false;
    // Match global binding publication. Use the caller's own program when
    // available, otherwise its including programs must agree.
    const owner = programs.projectOf(caller);
    const visible = visiblePrograms(owner, members, programs.standalone);
    if (visible.includes(owner)) return declared.has(owner);
    return visible.every((project) => declared.has(project));
  };
};

function arrayDeclarationPositions(file: ParsedFile): Set<string> {
  const positions = new Set<string>();
  for (const { qualifiedName, nameRange, type } of file.localDefs) {
    if (type === 'Interface' && qualifiedName === 'Array' && nameRange)
      positions.add(`${nameRange.startLine}:${nameRange.startCol}`);
  }
  return positions;
}

/** Host scripts are modules even when their embedded program has no export.
 * Context files keep their own compiler module-detection rules. */
function hostScriptPositions(
  facts: DeclarationScope,
  file: ParsedFile,
  project: GlobalProject,
  config: Projects | undefined,
  hostFiles: ReadonlySet<string> | undefined,
) {
  return (hostFiles?.has(file.filePath) ?? true)
    ? facts.globalNames
    : declarationPositions(facts, file.filePath, project, config?.nodeWorkspacePackages);
}

function arrayExtensionProjects(
  files: readonly ParsedFile[],
  programs: ReturnType<typeof declarationPrograms>,
  config: Projects | undefined,
  hostFiles: ReadonlySet<string> | undefined,
) {
  const augmented = new Set<GlobalProject>();
  for (const file of files) {
    const facts = declarationScope(file.captureSideChannel);
    if (!facts) continue;
    const arrays = arrayDeclarationPositions(file);
    if (!arrays.size) continue;
    const members = programs.membership
      ? programs.membership.get(file)
      : [programs.projectOf(file)];
    for (const project of members ?? []) {
      const positions = hostScriptPositions(facts, file, project, config, hostFiles);
      if (positions.some((position) => arrays.has(position))) augmented.add(project);
    }
  }
  return augmented;
}

/** Embedded scripts need their compiler options without publishing TS globals into the host. */
export function indexEmbeddedProjectOptions(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  config: Projects | undefined,
) {
  const nullModes = projectNullOverrides(indexes, config);
  const checked = checkedIndexOverrides(indexes, config);
  if (
    !checked &&
    !nullModes &&
    !config?.tsconfigs?.scopes.some(acceptsImplicitAny) &&
    !files.some((file) => file.localDefs.some((def) => def.qualifiedName === 'Array'))
  )
    return;
  const programs = declarationPrograms(files, indexes, config);
  const { projectOf, membership, standalone } = programs;
  const augmented = arrayExtensionProjects(files, programs, config, indexes.nameFallbackFiles);
  const affected = new Set<string>();
  possibleEmbeddedArrayExtensions.set(indexes.scopeTree, affected);
  const permissive = new Set<string>();
  for (const file of files) {
    // Vue also supplies imported context files excluded by noResolve.
    const members = membership?.get(file);
    if (membership && !members) continue;
    const projects = visiblePrograms(projectOf(file), members, standalone);
    if (nullModes) recordProjectNullModes(file.filePath, projects, nullModes);
    if (projects.some((project) => augmented.has(project))) affected.add(file.filePath);
    recordIndexOptions(file.filePath, projects, checked, permissive);
  }
  implicitIndexFiles.set(indexes.scopeTree, permissive);
}

/** Several declarations in the same lexical scope can publish a single
 * namespace. An import may select just one declaration. Keep every body's
 * exports reachable from it, without sharing any private bindings. */
export function indexLocalNamespaceFamily(def: SymbolDefinition, scopes: ScopeResolutionIndexes) {
  if (!def.qualifiedName || !def.declarationRange) return;
  const id = makeScopeId({
    filePath: def.filePath,
    range: def.declarationRange,
    kind: 'Namespace',
  });
  const parent = scopes.scopeTree.getParent(id);
  if (!parent) return;
  // In a reopened parent the other declarations can be in sibling bodies.
  const enclosing =
    parent.kind === 'Namespace' && def.namedExports?.includes(def.qualifiedName)
      ? scopes.accessibleNamespacesByScope.get(parent.id)?.[0]
      : undefined;
  const family =
    (enclosing && scopes.namespaceFqnBindings.get(enclosing)?.get(def.qualifiedName)) ??
    parent.bindings.get(def.qualifiedName);
  if (
    !family ||
    family.length < 2 ||
    family.find(({ def }) => def.type === 'Namespace')?.def.nodeId !== def.nodeId
  )
    return;
  // An import can select the value augmented by the namespace.
  const members = family.filter(({ def }) =>
    ['Class', 'Function', 'Enum', 'Namespace'].includes(def.type),
  );
  if (members.length > 1) registerNamespaceFamily(id, members, scopes);
}

/** Resolve an export assignment in its declaring file. It cannot supply
 * a named export or select a different file's class through a homonym. */
export function assignedClass(
  filePath: string,
  moduleScope: ScopeId,
  name: string,
  indexes: ScopeResolutionIndexes,
) {
  const bindings = indexes.scopeTree.getScope(moduleScope)?.bindings.get(name);
  const def = soleBindingDefinition(bindings ?? []);
  return def?.type === 'Class' && def.filePath === filePath ? def : undefined;
}

function assignedClasses(files: readonly ParsedFile[], indexes: ScopeResolutionIndexes) {
  const classes = new Map<string, SymbolDefinition>();
  for (const file of files) {
    const name = declarationScope(file.captureSideChannel)?.assignedExport;
    if (!name) continue;
    const def = assignedClass(file.filePath, file.moduleScope, name, indexes);
    if (def) classes.set(file.filePath, def);
  }
  return classes;
}

function bindAssignedClass(
  file: ParsedFile,
  names: Record<string, true>,
  classes: ReadonlyMap<string, SymbolDefinition>,
  indexes: ScopeResolutionIndexes,
) {
  const additions = indexes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
  for (const via of indexes.imports.statementsAt(file.moduleScope) ?? []) {
    if (via.kind !== 'namespace' || !via.targetFile || !names[':' + via.localName]) continue;
    const def = classes.get(via.targetFile);
    if (!def) continue;
    const bucket = additions.get(file.moduleScope) ?? new Map<string, BindingRef[]>();
    if (!bucket.has(via.localName))
      bucket.set(via.localName, [{ def, origin: 'import', via, declarationRange: via.atRange }]);
    additions.set(file.moduleScope, bucket);
  }
}

/** Bind local aliases only to values published by the selected namespace.
 * Keep the alias declaration and the remote definition at their own locations. */
export function bindNamespaceAliases(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
) {
  function aliasDefinition(scope: ScopeId, target: string, range: Range) {
    const dot = target.lastIndexOf('.');
    if (dot < 0) {
      const root = lookupNameClaim(scope, target, indexes, { purpose: 'value', position: range });
      // An unqualified import alias requires a namespace (TS2702 for a
      // plain class). An enum has one even without a namespace declaration.
      const [only] = root.bindings;
      if (root.bindings.length === 1 && only.def.type === 'Enum') return only.def;
      return namespaceFamilyOwner(root.bindings, indexes);
    }
    const qualifier = target.slice(0, dot);
    const name = target.slice(dot + 1);
    // A module alias can name a direct export without a declared namespace body.
    if (!qualifier.includes('.')) {
      const root = lookupNameClaim(scope, qualifier, indexes, {
        purpose: 'value',
        position: range,
      });
      const direct = publishedImportMember(root, name, indexes, 'value');
      if (direct !== undefined) return direct ?? undefined;
    }
    const members = declaredNamespaceValue(qualifier, name, scope, indexes, range);
    if (members?.size === 1) return members.values().next().value?.def;
    if (members) return namespaceFamilyOwner(members.values(), indexes);
  }

  const additions = indexes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
  let classes: ReadonlyMap<string, SymbolDefinition> | undefined;
  for (const file of files) {
    const metadata = declarationScope(file.captureSideChannel);
    if (metadata?.requireAssignments) {
      classes ??= assignedClasses(files, indexes);
      if (classes.size) bindAssignedClass(file, metadata.requireAssignments, classes, indexes);
    }
    const aliases = metadata?.namespaceAliases;
    if (!aliases) continue;
    for (const { scope, name, target, range } of aliases) {
      const def = aliasDefinition(scope, target, range);
      if (!def) continue;
      registerNamespaceAlias(indexes, name);
      const bucket = additions.get(scope) ?? new Map();
      bucket.set(name, [{ def, origin: 'namespace', declarationRange: range }]);
      additions.set(scope, bucket);
    }
  }
}

function globalPrograms(owner: GlobalProject, visible: readonly GlobalProject[]) {
  return visible.includes(owner) ? [owner] : visible;
}

/** Remember the programs of imported scripts without retaining their parsed files. */
function indexAmbientNamespaces(
  tree: ScopeResolutionIndexes['scopeTree'],
  ambientNames: GlobalBindings['ambientNames'],
  { membership, projectOf, standalone }: ReturnType<typeof declarationPrograms>,
  programs: readonly TsconfigScope[],
) {
  if (!ambientNames.size) return;
  const scripts = membership ? new Map<string, readonly GlobalProject[]>() : undefined;
  ambientNamespaces.set(tree, (scope, name) => {
    if (!scripts) return ambientNames.get(projectOf(scope))?.has(name) ?? false;
    let projects = scripts.get(scope.filePath);
    if (!projects) {
      // A JavaScript root can be absent from the TypeScript import closure.
      // Include programs without declarations when testing agreement.
      const owner = projectOf(scope);
      const selected = new Set<GlobalProject>(
        programs.filter((p) => selectionOf(p)(scope.filePath)),
      );
      if (typeof owner === 'string') selected.add(owner);
      projects = globalPrograms(owner, visiblePrograms(owner, selected, standalone));
      scripts.set(scope.filePath, projects);
    }
    return projects.length > 0 && projects.every((project) => ambientNames.get(project)?.has(name));
  });
  return scripts;
}

/** Publish globals at the module scope so lexical declarations retain precedence. */
export function bindGlobalDeclarations(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
) {
  implicitIndexFiles.delete(indexes.scopeTree);
  ambientNamespaces.delete(indexes.scopeTree);
  const declarations = projectsByFiles.get(files);
  const config = declarations?.config;
  const nullModes = projectNullOverrides(indexes, config);
  const checked = checkedIndexOverrides(indexes, config);
  if (!declarations?.globals) return;
  const programs = declarationPrograms(files, indexes, config);
  const { projectOf, membership, standalone } = programs;
  const programIds = new Map(config?.tsconfigs?.scopes.map((scope, index) => [scope, index]));
  const permissive = new Set<string>();
  implicitIndexFiles.set(indexes.scopeTree, permissive);
  const bindings = new GlobalBindings(indexes, programIds, config?.nodeWorkspacePackages);
  for (const file of files) bindings.collect(file, membership, projectOf);
  const scriptPrograms = indexAmbientNamespaces(
    indexes.scopeTree,
    bindings.ambientNames,
    programs,
    effectivePrograms(config?.tsconfigs),
  );
  for (const file of files) {
    visibleGlobals.delete(file);
    const owner = projectOf(file);
    const projects = membership?.get(file);
    if (membership && !projects) continue;
    const visible = visiblePrograms(owner, projects, standalone);
    if (nullModes) recordProjectNullModes(file.filePath, visible, nullModes);
    recordIndexOptions(file.filePath, visible, checked, permissive);
    const globals = globalPrograms(owner, visible);
    if (scriptPrograms && /\.[cm]?jsx?$/i.test(file.filePath))
      scriptPrograms.set(file.filePath, globals);
    bindings.publish(file, globals);
  }
}
