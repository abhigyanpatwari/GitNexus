import type {
  ImportItem,
  ParsedFile,
  ParsedImport,
  Scope,
  SymbolDefinition,
} from 'gitnexus-shared';
import type {
  ImportResolutionContext,
  ImportResolutionWorkspace,
} from '../../scope-resolution/contract/scope-resolver.js';
import {
  RustLayoutCrateName,
  type RustModuleLocation,
  rustCargoImportedModules,
  rustCargoMayImportCrate,
  rustIsExclusiveCargoRoot,
  rustUsesRelativeImportPaths,
} from './cargo-targets.js';
import { rustRestrictionAdmits, rustWildcardCollisionNamespaces } from './simple-hooks.js';
import { canonicalRustIdent } from './visibility.js';
import { isStandardCrate, standardMacroAt } from './macro-evaluation.js';
import {
  rustAmbiguousLayoutCrate,
  rustImportRestrictionKey,
  rustMissingModule,
  rustModuleLocations,
} from './module-tree.js';
import {
  RustInlineImports,
  type RustImportModule,
  type RustModuleItems,
} from './inline-imports.js';
import type { RustMacroFacts } from './captures.js';

type RustImportTarget = string | readonly string[] | null;

interface ImportWorkspace {
  readonly files: ReadonlyMap<string, ParsedFile>;
  readonly scopes: ReadonlyMap<string, Scope>;
  readonly definitionsByFile: ReadonlyMap<string, ReadonlyMap<string, readonly SymbolDefinition[]>>;
  readonly moduleDefinitions: ReadonlySet<string>;
  readonly importsByScope: ReadonlyMap<string, ReadonlyMap<string, readonly ParsedImport[]>>;
  readonly reexportsByFile: ReadonlyMap<string, ReadonlyMap<string, readonly ScopedReexport[]>>;
  /** `pub use …::*` statements per file, keyed by the module path they sit in. */
  readonly globReexportsByFile: ReadonlyMap<string, ReadonlyMap<string, readonly ParsedImport[]>>;
  /** `pub(crate)`, `pub(super)` and private module-level globs, keyed the same way. */
  readonly restrictedGlobsByFile: ReadonlyMap<string, ReadonlyMap<string, readonly ParsedImport[]>>;
  /** Files by module scope id, for hooks that only receive the scope. */
  readonly filesByModuleScope: ReadonlyMap<string, ParsedFile>;
  /** Defs declared directly in a file's module scope (not nested scopes). */
  readonly fileModuleItems: ReadonlySet<string>;
  /** Inline module path (`a::b`) of a scope inside its file; `''` at file level. */
  readonly moduleOf: (scopeId: string) => string;
  /** `#[macro_export]` macros by name: items of their crate root, not of their module. */
  readonly exportedMacros: ReadonlyMap<string, readonly SymbolDefinition[]>;
  /** Globs resolved to an inline `mod` (`inlineGlobTarget`), by statement. */
  readonly inlineGlobs: Map<ParsedImport, InlineGlob>;
}

/** An inline `mod` a glob names: its host file and the module's scope. */
interface InlineGlob {
  readonly file: string;
  readonly scope: Scope;
  readonly variants?: ReadonlyMap<string, readonly SymbolDefinition[]>;
}

interface ScopedReexport {
  readonly module: string;
  readonly imported: Extract<ParsedImport, { kind: 'reexport' }>;
}

const importWorkspace = new WeakMap<readonly ParsedFile[], ImportWorkspace>();

function workspaceFor(context: ImportResolutionContext): ImportWorkspace {
  let workspace = importWorkspace.get(context.parsedFiles);
  if (workspace !== undefined) return workspace;
  const definitionsByFile = new Map<string, Map<string, SymbolDefinition[]>>();
  const moduleDefinitions = new Set<string>();
  const importsByScope = new Map<string, Map<string, ParsedImport[]>>();
  const reexportsByFile = new Map<string, Map<string, ScopedReexport[]>>();
  const globReexportsByFile = new Map<string, Map<string, ParsedImport[]>>();
  const restrictedGlobsByFile = new Map<string, Map<string, ParsedImport[]>>();
  const fileModuleItems = new Set<string>();
  const scopes = new Map(
    context.parsedFiles.flatMap((file) => file.scopes.map((scope) => [scope.id, scope] as const)),
  );
  const moduleByScope = new Map<string, string>();
  const moduleAt = (scopeId: string): string => {
    const cached = moduleByScope.get(scopeId);
    if (cached !== undefined) return cached;
    const scope = scopes.get(scopeId);
    if (scope === undefined) return '';
    const parent = scope.parent === null ? '' : moduleAt(scope.parent);
    const own =
      scope.kind === 'Namespace'
        ? scope.ownedDefs
            .find((def) => def.type === 'Namespace')
            ?.qualifiedName?.split('.')
            .pop()
        : undefined;
    const module = [parent, own].filter(Boolean).join('::');
    moduleByScope.set(scopeId, module);
    return module;
  };
  for (const file of context.parsedFiles) {
    const byName = new Map<string, SymbolDefinition[]>();
    const reexports = new Map<string, ScopedReexport[]>();
    definitionsByFile.set(file.filePath, byName);
    reexportsByFile.set(file.filePath, reexports);
    for (const def of file.localDefs) {
      const name = def.qualifiedName?.split('.').pop();
      if (!name) continue;
      const entries = byName.get(name) ?? [];
      entries.push(def);
      byName.set(name, entries);
    }
    for (const scope of file.scopes) {
      if (scope.kind !== 'Module' && scope.kind !== 'Namespace') continue;
      for (const bindings of scope.bindings.values()) {
        for (const binding of bindings) {
          if (binding.origin !== 'local') continue;
          moduleDefinitions.add(binding.def.nodeId);
          if (scope.id === file.moduleScope) fileModuleItems.add(binding.def.nodeId);
        }
      }
    }
    for (const imp of file.parsedImports) {
      if (imp.kind !== 'wildcard') continue;
      const scope = imp.declaredAtScope ?? file.moduleScope;
      const owner = scopes.get(scope);
      if (owner?.kind !== 'Module' && owner?.kind !== 'Namespace') continue;
      // Most files have no module globs. Keep each visibility index sparse.
      const byFile = imp.reexportsName === false ? restrictedGlobsByFile : globReexportsByFile;
      let byModule = byFile.get(file.filePath);
      if (byModule === undefined) {
        byModule = new Map();
        byFile.set(file.filePath, byModule);
      }
      const module = moduleAt(scope);
      const entries = byModule.get(module) ?? [];
      entries.push(imp);
      byModule.set(module, entries);
    }
    for (const imp of file.parsedImports) {
      if (!('localName' in imp)) continue;
      const scope = imp.declaredAtScope ?? file.moduleScope;
      let names = importsByScope.get(scope);
      if (names === undefined) importsByScope.set(scope, (names = new Map()));
      const entries = names.get(imp.localName) ?? [];
      entries.push(imp);
      names.set(imp.localName, entries);
      const owner = scopes.get(scope);
      if (imp.kind === 'reexport' && (owner?.kind === 'Module' || owner?.kind === 'Namespace')) {
        const modules = reexports.get(imp.localName) ?? [];
        modules.push({ module: moduleAt(scope), imported: imp });
        reexports.set(imp.localName, modules);
      }
    }
  }
  const exportedMacros = new Map<string, SymbolDefinition[]>();
  for (const file of context.parsedFiles) {
    for (const def of rustMacroDefs(file, (fact) => fact.exported)) {
      fileModuleItems.delete(def.nodeId);
      moduleDefinitions.delete(def.nodeId);
      const name = def.qualifiedName?.split('.').pop() ?? '';
      exportedMacros.set(name, [...(exportedMacros.get(name) ?? []), def]);
    }
  }
  workspace = {
    exportedMacros,
    files: new Map(context.parsedFiles.map((file) => [file.filePath, file])),
    scopes,
    definitionsByFile,
    moduleDefinitions,
    importsByScope,
    reexportsByFile,
    globReexportsByFile,
    restrictedGlobsByFile,
    filesByModuleScope: new Map(context.parsedFiles.map((file) => [file.moduleScope, file])),
    fileModuleItems,
    moduleOf: moduleAt,
    inlineGlobs: new Map(),
  };
  importWorkspace.set(context.parsedFiles, workspace);
  return workspace;
}

export function rustInlineScopePath(
  scope: string | undefined,
  parsedFiles: readonly ParsedFile[],
): string {
  return scope === undefined ? '' : moduleOf(workspaceFor({ parsedFiles }), scope);
}

/** A file's module-level macro facts (`captures.ts`), when its capture pass recorded them. */
export function rustMacroFactsOf(file: ParsedFile): RustMacroFacts {
  const facts = file.captureSideChannel as Partial<RustMacroFacts> | undefined;
  return Array.isArray(facts?.macros) && Array.isArray(facts?.mods)
    ? (facts as RustMacroFacts)
    : { macros: [], mods: [] };
}

/** The module-level `macro_rules!` defs of `file` whose facts pass `keep`. */
export function rustMacroDefs(
  file: ParsedFile,
  keep: (fact: RustMacroFacts['macros'][number]) => boolean = (fact) => !fact.exportOnly,
): readonly SymbolDefinition[] {
  return rustMacroFactsOf(file).macros.flatMap((fact) => {
    if (!keep(fact)) return [];
    const def = file.localDefs.find(
      (candidate) =>
        candidate.type === 'Macro' &&
        candidate.qualifiedName?.split('.').pop() === fact.name &&
        candidate.declarationRange?.startLine === fact.line,
    );
    return def === undefined ? [] : [def];
  });
}

function macroRootsOf(file: string, context: ImportResolutionWorkspace): ReadonlySet<string> {
  const locations = rustModuleLocations(file, '', ['crate'], false, context);
  if (locations !== undefined) return new Set(locations.map((root) => root.file));
  const root = rustLayoutCrateRootOf(file, context, context.allFilePaths);
  return new Set(root === null ? [] : [root]);
}

/** Exported macros published by the crate whose entry file is `root`. */
function exportedMacrosOf(
  root: string,
  name: string | undefined,
  context: ImportResolutionWorkspace,
): readonly SymbolDefinition[] {
  const workspace = workspaceFor(context);
  const defs =
    name === undefined
      ? [...workspace.exportedMacros.values()].flat()
      : (workspace.exportedMacros.get(name) ?? []);
  return defs.filter((def) => macroRootsOf(def.filePath, context).has(root));
}

/** The crate root `file` belongs to by the layout's module tree; null for none. */
function layoutCrateRootOf(
  file: string,
  workspace: ImportWorkspace,
  files: ReadonlySet<string>,
): string | null {
  let at: LayoutModule | null = layoutModuleOf(file, workspace, files);
  for (let guard = 0; at !== null && guard < 64; guard++) {
    if (at.file !== null && isLayoutCrateRoot(at.file, workspace, files)) return at.file;
    at = layoutParent(at, workspace, files);
  }
  return null;
}

/** The layout's parent file module of `file`, or null at or above a crate root. */
export function rustLayoutParentFile(
  file: string,
  context: ImportResolutionContext,
  files: ReadonlySet<string>,
): string | null {
  const workspace = workspaceFor(context);
  return layoutParent(layoutModuleOf(file, workspace, files), workspace, files)?.file ?? null;
}

/** The file of the module `name` that `file` declares (`mod name;`), by the layout. */
export function rustLayoutChildFile(
  file: string,
  name: string,
  context: ImportResolutionContext,
  files: ReadonlySet<string>,
): string | null {
  const workspace = workspaceFor(context);
  return walkLayout(layoutModuleOf(file, workspace, files), [name], '', workspace, files);
}

/** The layout crate root of `file`, or null. */
export function rustLayoutCrateRootOf(
  file: string,
  context: ImportResolutionContext,
  files: ReadonlySet<string>,
): string | null {
  return layoutCrateRootOf(file, workspaceFor(context), files);
}

/** A qualified invocation must reach the same definition in every target compiling the caller. */
export function rustCrateMacros(
  caller: string,
  name: string,
  context: ImportResolutionWorkspace,
): readonly SymbolDefinition[] {
  const defs = workspaceFor(context).exportedMacros.get(name);
  if (!defs) return [];
  const roots = macroRootsOf(caller, context);
  return defs.filter((def) => {
    if (def.filePath === caller) return true;
    if (!roots.size) return false;
    const owners = macroRootsOf(def.filePath, context);
    for (const root of roots) if (!owners.has(root)) return false;
    return true;
  });
}

/** The modules a macro path names (everything before its last segment). */
export function rustMacroPathModules(
  file: string,
  read: ParsedImport & { importedName: string },
  context: ImportResolutionWorkspace,
): readonly RustImportModule[] | undefined {
  // A leading `::` marks the path absolute (`importModules` reads that from `read`); it is no segment.
  return importModules(
    read.targetRaw.replace(/^::/u, '').split('::').slice(0, -1).map(canonicalRustIdent),
    read,
    file,
    context,
  );
}

/** The `#[macro_export]` macros called `name` of the crates whose root module a macro path names
 * (`shared::m!`, `::shared::m!`): every one is an item of its crate's root, wherever it is defined.
 * A path that names a module below the root, or no indexed crate, finds none. */
export function rustRootMacros(
  modules: readonly RustImportModule[] | undefined,
  name: string,
  context: ImportResolutionWorkspace,
): readonly SymbolDefinition[] {
  if (!modules?.length || modules.some((at) => at.module !== '')) return [];
  const defs = new Map<string, SymbolDefinition>();
  for (const at of modules)
    for (const def of exportedMacrosOf(at.file, name, context)) defs.set(def.nodeId, def);
  return [...defs.values()];
}

/** Whether the modules a macro path names are the root module of the caller's crate, where
 * `#[macro_export]` macros are items (`self::m!` there, `super::m!` from a child). */
export function rustMacroPathIsCrateRoot(
  file: string,
  modules: readonly RustImportModule[] | undefined,
  context: ImportResolutionWorkspace,
): boolean {
  const roots = macroRootsOf(file, context);
  return (
    modules !== undefined &&
    modules.length > 0 &&
    modules.every((at) => at.module === '' && roots.has(at.file))
  );
}

/** Visible imports of the requested macro in the module named by its path. */
export function rustMacroPathImports(
  file: string,
  read: ParsedImport & { importedName: string },
  context: ImportResolutionWorkspace,
  modules = rustMacroPathModules(file, read, context),
): readonly { scope: Scope; source: ParsedImport }[] {
  const workspace = workspaceFor(context);
  const name = canonicalRustIdent(read.importedName);
  return (modules ?? []).flatMap((at) => {
    const scope = projections(workspace).modules.get(moduleKey(at.file, at.module));
    if (scope === undefined) return [];
    const named = workspace.importsByScope.get(scope.id);
    const imports = [
      ...(named?.get(name) ?? []),
      ...(named?.get(`r#${name}`) ?? []),
      ...moduleGlobs(at, workspace),
    ];
    return imports
      .filter((source) =>
        rustRestrictionAdmits(
          source.restrictedVisibility,
          at.file,
          file,
          context,
          read.declaredAtScope,
          read,
        ),
      )
      .map((source) => ({ scope, source }));
  });
}

/**
 * Names a glob `use m::*` brings in from the file whose module scope is
 * `targetModuleScope`, out of the shared finalizer's candidates (the file's
 * defs plus its re-export closure).
 *
 * A file's defs of a name also hold impl methods and items of inline `mod`
 * blocks, neither nameable through `m::*`. So a name passes when the file's
 * module declares it itself, and then binds those items alone
 * (`rustModuleItemsNamed`); or when the file's module republishes it through a
 * `pub use` of its own, whatever an inline module or impl calls that name.
 *
 * A restricted item is offered too, because this list is shared by every
 * importer and the modules its visibility reaches do see it; for any other
 * importer `rustWildcardCollisionNamespaces` leaves it out.
 */
export function rustWildcardNames(
  targetModuleScope: string,
  availableNames: readonly string[],
  parsedFiles: readonly ParsedFile[],
  inherited?: { has(name: string): boolean },
): readonly string[] {
  const workspace = workspaceFor({ parsedFiles });
  const file = workspace.filesByModuleScope.get(targetModuleScope);
  if (file === undefined) return [];
  const definitions = workspace.definitionsByFile.get(file.filePath);
  const reexports = workspace.reexportsByFile.get(file.filePath);
  const files = projections(workspace).filePaths;
  const rootMacros = exportedMacrosOf(file.filePath, undefined, {
    parsedFiles,
    allFilePaths: files,
    resolutionConfig: undefined,
  }).map((def) => def.qualifiedName?.split('.').pop() ?? '');
  const names = availableNames.filter((name) => {
    const defs = definitions?.get(name);
    return (
      inherited?.has(name) ||
      defs?.some((def) => workspace.fileModuleItems.has(def.nodeId)) ||
      reexports?.get(name)?.some((reexport) => reexport.module === '') === true
    );
  });
  return [...new Set([...names, ...rootMacros])];
}

/**
 * The items a file's module declares under `name`: a `mod x` and a `fn x` of
 * one file are both `m::x`. Impl methods and an inline module's items share
 * the simple name but are not the module's.
 */
export function rustModuleItemsNamed(
  targetModuleScope: string,
  name: string,
  parsedFiles: readonly ParsedFile[],
): readonly SymbolDefinition[] {
  const workspace = workspaceFor({ parsedFiles });
  const file = workspace.filesByModuleScope.get(targetModuleScope);
  if (file === undefined) return [];
  const defs = definitionsNamed(canonicalRustIdent(name), file.filePath, workspace);
  const files = projections(workspace).filePaths;
  return [
    ...defs.filter((def) => workspace.fileModuleItems.has(def.nodeId)),
    ...exportedMacrosOf(file.filePath, name, {
      parsedFiles,
      allFilePaths: files,
      resolutionConfig: undefined,
    }),
  ];
}

const moduleKey = (file: string, module: string) => `${file}\0${module}`;

/** The exact file or inline module that owns a binding in a qualified path. */
export function rustModuleScope(
  at: RustImportModule,
  parsedFiles: readonly ParsedFile[],
): Scope | undefined {
  return projections(workspaceFor({ parsedFiles })).modules.get(moduleKey(at.file, at.module));
}

function moduleOf(workspace: ImportWorkspace, scopeId: string): string {
  return workspace.moduleOf(scopeId).split('::').map(canonicalRustIdent).join('::');
}

interface ProjectionIndex {
  readonly modules: ReadonlyMap<string, Scope>;
  readonly filePaths: ReadonlySet<string>;
}

const projectionIndexes = new WeakMap<ImportWorkspace, ProjectionIndex>();
function projections(workspace: ImportWorkspace): ProjectionIndex {
  const cached = projectionIndexes.get(workspace);
  if (cached) return cached;
  const modules = new Map<string, Scope>();
  const namespaceScopes = new Map<string, boolean>();
  const isModuleItem = (scope: Scope): boolean => {
    const cached = namespaceScopes.get(scope.id);
    if (cached !== undefined) return cached;
    const parent = workspace.scopes.get(scope.parent ?? '');
    const eligible =
      scope.kind === 'Module' ||
      (scope.kind === 'Namespace' && parent !== undefined && isModuleItem(parent));
    namespaceScopes.set(scope.id, eligible);
    return eligible;
  };
  for (const [file, parsed] of workspace.files) {
    modules.set(moduleKey(file, ''), workspace.scopes.get(parsed.moduleScope)!);
    for (const scope of parsed.scopes) {
      if (scope.kind === 'Namespace' && isModuleItem(scope))
        modules.set(moduleKey(file, moduleOf(workspace, scope.id)), scope);
    }
  }
  const index = { modules, filePaths: new Set(workspace.files.keys()) };
  projectionIndexes.set(workspace, index);
  return index;
}

function rememberModule(
  workspace: ImportWorkspace,
  source: ParsedImport,
  at: RustImportModule,
): void {
  const scope = projections(workspace).modules.get(moduleKey(at.file, at.module));
  if (scope !== undefined) workspace.inlineGlobs.set(source, { file: at.file, scope });
}

function projectedModule(
  workspace: ImportWorkspace,
  source: ParsedImport,
): RustImportModule | undefined {
  const at = workspace.inlineGlobs.get(source);
  return at === undefined ? undefined : { file: at.file, module: moduleOf(workspace, at.scope.id) };
}

function definitionsNamed(
  name: string,
  file: string,
  workspace: ImportWorkspace,
): readonly SymbolDefinition[] {
  const definitions = workspace.definitionsByFile.get(file);
  return definitions?.get(name) ?? definitions?.get(`r#${name}`) ?? [];
}

/** Each scoped lookup is tied to one immutable resolution workspace. */
const inlineLookups = new WeakMap<
  ImportWorkspace,
  { config: unknown; lookup: RustInlineImports }
>();

function inlineProjection(context: ImportResolutionWorkspace): RustInlineImports {
  const workspace = workspaceFor(context);
  const previous = inlineLookups.get(workspace);
  if (previous !== undefined && previous.config === context.resolutionConfig)
    return previous.lookup;
  const surfaces = new Map<string, RustModuleItems>();
  const items = (at: RustImportModule): RustModuleItems | undefined => {
    const key = moduleKey(at.file, at.module);
    const cached = surfaces.get(key);
    if (cached !== undefined) return cached;
    const scope = projections(workspace).modules.get(key);
    if (scope === undefined) return undefined;
    const own = new Map<string, SymbolDefinition[]>();
    for (const [name, bindings] of scope.bindings) {
      const defs = bindings
        .filter(
          (binding) =>
            binding.origin === 'local' && workspace.moduleDefinitions.has(binding.def.nodeId),
        )
        .map((binding) => binding.def);
      if (defs.length > 0) own.set(canonicalRustIdent(name), defs);
    }
    const spelled = workspace.moduleOf(scope.id);
    const named = new Map(
      [...(workspace.importsByScope.get(scope.id) ?? [])].map(([name, imports]) => [
        canonicalRustIdent(name),
        imports,
      ]),
    );
    const surface = {
      own,
      named,
      globs: [
        ...(workspace.globReexportsByFile.get(at.file)?.get(spelled) ?? []),
        ...(workspace.restrictedGlobsByFile.get(at.file)?.get(spelled) ?? []),
      ],
    };
    surfaces.set(key, surface);
    return surface;
  };
  const scopeOf = (at: RustImportModule) =>
    projections(workspace).modules.get(moduleKey(at.file, at.module))?.id;
  const lookup = new RustInlineImports({
    items,
    restrictionKey: (file, visibility) =>
      rustImportRestrictionKey(visibility, file, context) ?? JSON.stringify([file, visibility]),
    namespaces: (def, at) => rustWildcardCollisionNamespaces(def, at.file, context, scopeOf(at)),
    visible: (item, at, source) => itemAdmitted(item, at.file, scopeOf(at), source, context),
    targets: (at, source) => {
      const path = source.targetRaw.split('::').filter(Boolean).map(canonicalRustIdent);
      if (source.kind !== 'wildcard') path.pop();
      return importModules(path, source, at.file, context) ?? [];
    },
  });
  inlineLookups.set(workspace, { config: context.resolutionConfig, lookup });
  return lookup;
}

/** Named uses retain the source path and restriction after import linking. */
export function rustNamedImports(
  scope: string,
  name: string,
  context: ImportResolutionWorkspace,
): readonly ParsedImport[] | undefined {
  const named = workspaceFor(context).importsByScope.get(scope);
  if (!named) return;
  const plain = named.get(name);
  const raw = named.get(`r#${name}`);
  // Both spellings bind the same Rust identifier (E0252).
  return plain && raw ? [...plain, ...raw] : (plain ?? raw);
}

/** Check the visibility of each re-export, both for an alias and for
 * the name on its right-hand side. These can have different viewers. */
export function* rustVisibleAliasItems(
  at: RustImportModule,
  name: string,
  viewer: string,
  scope: string,
  context: ImportResolutionWorkspace,
): Generator<SymbolDefinition> {
  for (const item of inlineProjection(context).named(at, canonicalRustIdent(name))) {
    if (itemAdmitted(item, viewer, scope, undefined, context)) yield item.def;
  }
}

export function rustNamedItems(
  source: ParsedImport,
  targetFile: string,
  _importer: string,
  context: ImportResolutionWorkspace,
): readonly ImportItem[] | undefined {
  const at = projectedModule(workspaceFor(context), source);
  if (at?.file !== targetFile || !('importedName' in source)) return undefined;
  return inlineProjection(context).named(at, canonicalRustIdent(source.importedName));
}

export function rustWildcardItems(
  source: ParsedImport,
  targetFile: string,
  _importer: string,
  parsedFiles: readonly ParsedFile[],
  context?: ImportResolutionWorkspace,
): ReadonlyMap<string, readonly (ImportItem | SymbolDefinition)[]> | undefined {
  const workspace = workspaceFor({ parsedFiles });
  const variants = workspace.inlineGlobs.get(source);
  if (variants?.file === targetFile && variants.variants) return variants.variants;
  const at = projectedModule(workspace, source);
  if (at?.file !== targetFile) return undefined;
  return inlineProjection(
    context ?? {
      parsedFiles,
      allFilePaths: projections(workspace).filePaths,
      resolutionConfig: undefined,
    },
  ).wildcard(at);
}

function lexicalPathBlocked(
  head: string,
  imported: ParsedImport,
  fromFile: string,
  workspace: ImportWorkspace,
): boolean {
  const file = workspace.files.get(fromFile);
  if (file === undefined) return false;
  let scope = workspace.scopes.get(imported.declaredAtScope ?? file.moduleScope);
  while (scope !== undefined) {
    const names = workspace.importsByScope.get(scope.id);
    const shadows = (other: ParsedImport) => other !== imported;
    if (names?.get(head)?.some(shadows) || names?.get(`r#${head}`)?.some(shadows)) return true;
    const local = (scope.bindings.get(head) ?? []).filter((b) => b.origin === 'local');
    if (
      local.some((b) =>
        ['Class', 'Struct', 'Enum', 'Trait', 'TypeAlias', 'Union'].includes(b.def.type),
      )
    )
      return true;
    if (scope.kind === 'Namespace' || local.some((b) => b.def.type === 'Namespace')) break;
    scope = scope.parent === null ? undefined : workspace.scopes.get(scope.parent);
  }
  return false;
}

function importModules(
  path: readonly string[],
  source: ParsedImport,
  from: string,
  context: ImportResolutionWorkspace,
): readonly RustImportModule[] | undefined {
  const workspace = workspaceFor(context);
  const at = moduleOf(
    workspace,
    source.declaredAtScope ?? workspace.files.get(from)?.moduleScope ?? '',
  );
  const absolute = source.targetRaw.startsWith('::');
  const cargo = rustCargoImportedModules(context.resolutionConfig, from, path, at, absolute);
  if (cargo !== undefined) return cargo;
  const logical = rustModuleLocations(from, at, path, absolute, context);
  if (logical !== undefined) return logical;
  if (!LAYOUT_PATH_HEADS.has(path[0] ?? '')) return undefined;
  const location = layoutGlobLocation(path, from, context.allFilePaths, {
    parsedFiles: context.parsedFiles,
    parsedImport: source,
  });
  if (location === undefined) return undefined;
  return location === null ? [] : [location];
}

function namedModuleTarget(
  at: RustImportModule,
  imported: ParsedImport & { importedName: string },
  from: string,
  context: ImportResolutionWorkspace,
): RustImportTarget {
  if (!context.allFilePaths.has(at.file)) return null;
  const workspace = workspaceFor(context);
  if (at.module !== '') {
    rememberModule(workspace, imported, at);
    return at.file;
  }
  const name = canonicalRustIdent(imported.importedName);
  const own = rustModuleItemsNamed(
    workspace.files.get(at.file)?.moduleScope ?? '',
    name,
    context.parsedFiles,
  );
  if (own.some((def) => def.filePath !== at.file))
    return uniqueTargets(own.map((def) => def.filePath));
  if (own.length > 0) {
    if (
      !own.some(
        (def) =>
          rustWildcardCollisionNamespaces(def, from, context, imported.declaredAtScope, imported)
            .length > 0,
      )
    )
      return null;
    if (definitionsNamed(name, at.file, workspace).length !== own.length)
      rememberModule(workspace, imported, at);
    return at.file;
  }
  const byScope = workspace.files.get(at.file)?.moduleScope;
  const imports = workspace.importsByScope.get(byScope ?? '');
  const named = imports?.get(name) ?? imports?.get(`r#${name}`);
  const visible = (source: ParsedImport) =>
    rustRestrictionAdmits(
      source.restrictedVisibility,
      at.file,
      from,
      context,
      imported.declaredAtScope,
      imported,
    );
  if (named !== undefined) {
    if (!named.some(visible)) return null;
    if (named.length > 1 || named.some((entry) => entry.kind !== 'reexport'))
      rememberModule(workspace, imported, at);
    return at.file;
  }
  return fileGlobImportTarget(at, name, from, imported, visible, context);
}

function moduleGlobs(at: RustImportModule, workspace: ImportWorkspace): readonly ParsedImport[] {
  return [
    ...(workspace.globReexportsByFile.get(at.file)?.get(at.module) ?? []),
    ...(workspace.restrictedGlobsByFile.get(at.file)?.get(at.module) ?? []),
  ];
}

function fileGlobImportTarget(
  at: RustImportModule,
  name: string,
  from: string,
  imported: ParsedImport,
  visible: (publication: ParsedImport) => boolean,
  context: ImportResolutionWorkspace,
): string | null {
  const published = moduleGlobs(at, workspaceFor(context)).filter(visible);
  if (!published.length) return null;
  if (visibleNamedItem(at, name, from, imported, context)) return at.file;
  return publishesOpaqueModule(at, published, from, imported, context) ? at.file : null;
}

/** An external module can publish names outside this index. A closed local
 * module cannot supply a missing name merely by containing a glob. */
function publishesOpaqueModule(
  at: RustImportModule,
  published: readonly ParsedImport[],
  viewer: string,
  imported: ParsedImport,
  context: ImportResolutionWorkspace,
): boolean {
  const workspace = workspaceFor(context);
  const stack = published.map((source) => ({ at, source }));
  const seen = new Set<ParsedImport>();
  while (stack.length) {
    const next = stack.pop()!;
    if (seen.has(next.source)) continue;
    seen.add(next.source);
    if (
      !rustRestrictionAdmits(
        next.source.restrictedVisibility,
        next.at.file,
        viewer,
        context,
        imported.declaredAtScope,
        imported,
      )
    )
      continue;
    const path = next.source.targetRaw.split('::').filter(Boolean).map(canonicalRustIdent);
    const modules = importModules(path, next.source, next.at.file, context);
    if (!modules?.length && !LAYOUT_PATH_HEADS.has(path[0])) return true;
    for (const child of modules ?? []) {
      const imports = moduleGlobs(child, workspace);
      stack.push(...imports.map((source) => ({ at: child, source })));
    }
  }
  return false;
}

/** What a glob in the walk of `rustGlobIsOpaque` can export: `closed` nothing foreign, `opaque`
 * anything, or (an object) whatever the module it names publishes. `target` is the file the index
 * resolved the glob to, for when its module cannot be found by path. */
export type RustGlobExports = 'closed' | 'opaque' | { readonly target: string | undefined };

/** The published globs `source`, written in `viewer`, may see. */
function visiblePublished(
  published: readonly PublishedGlobs[],
  viewer: string,
  source: ParsedImport,
  context: ImportResolutionWorkspace,
  named: boolean,
): { glob: ParsedImport; from: string }[] {
  return published.flatMap(({ file, globs }) =>
    globs
      .filter((glob) =>
        rustRestrictionAdmits(
          glob.restrictedVisibility,
          file,
          viewer,
          context,
          source.declaredAtScope,
          named ? source : undefined,
        ),
      )
      .map((glob) => ({ glob, from: file })),
  );
}

interface PublishedGlobs {
  readonly file: string;
  readonly module: string;
  readonly globs: readonly ParsedImport[];
}

/** The globs published by the modules a glob names, or, when no module was found by path, by the
 * root module of the file it resolved to (a glob of a crate names its root): a `pub use` inside a
 * module of that file is an item of that module, not of the root; undefined when neither tells. */
function publishedGlobs(
  modules: readonly RustImportModule[] | undefined,
  target: string | undefined,
  workspace: ImportWorkspace,
): readonly PublishedGlobs[] | undefined {
  if (modules?.length) return modules.map((at) => ({ ...at, globs: moduleGlobs(at, workspace) }));
  return target === undefined
    ? undefined
    : [{ file: target, module: '', globs: moduleGlobs({ file: target, module: '' }, workspace) }];
}

/** Unqualified macros and the crate roots of qualified paths occupy different namespaces. */
export type RustGlobNamespace = 'macro' | 'type';

/** A local re-export such as `use hidden as std` may export only a macro.
 * Keep paths into another module opaque when following a second import. */
function unqualifiedImportMayBind(
  source: ParsedImport,
  file: string,
  context: ImportResolutionWorkspace,
  namespace: RustGlobNamespace,
): boolean {
  if (!('importedName' in source) || source.targetRaw.includes('::')) return true;
  const workspace = workspaceFor(context);
  const parsed = workspace.files.get(file);
  const scope = workspace.scopes.get(source.declaredAtScope ?? parsed?.moduleScope ?? '');
  if (!scope || !parsed) return true;
  const name = canonicalRustIdent(source.importedName);
  const other = workspace.importsByScope.get(scope.id)?.get(name);
  if (other?.some((imp) => imp !== source)) return true;
  if (moduleGlobs({ file, module: workspace.moduleOf(scope.id) }, workspace).length) return true;
  const local = scope.bindings.get(name)?.filter((entry) => entry.origin === 'local');
  if (
    local?.some(({ def }) =>
      rustWildcardCollisionNamespaces(def, file, context, scope.id, source).includes(namespace),
    )
  )
    return true;
  // A use declaration imports each namespace independently. A local
  // struct or function can coexist with a macro from the prelude or one
  // published at the crate root by #[macro_export] in a nested module.
  if (namespace === 'macro') {
    return (
      !local?.length ||
      !!standardMacroAt(name) ||
      (!workspace.moduleOf(scope.id) && mayExportMacro(file, name, context))
    );
  }
  const external = (rustMacroFactsOf(parsed).externCrates ?? []).some(
    (item) => (item.alias ?? item.name) === name,
  );
  // A re-export of the same standard crate does not displace that crate.
  if (isStandardCrate(name)) return canonicalRustIdent(source.localName) !== name || external;
  return (
    !local?.length || external || rustCargoMayImportCrate(context.resolutionConfig, file, name)
  );
}

function mayExportMacro(file: string, name: string, context: ImportResolutionWorkspace): boolean {
  const parsed = workspaceFor(context).files.get(file);
  return (
    !!parsed &&
    (rustMacroFactsOf(parsed).proceduralMacros?.includes(name) ||
      exportedMacrosOf(file, name, context).length > 0)
  );
}

/** Follow a named import or re-export to distinguish a macro from an unrelated type or value. */
export function importMayBindMacroName(
  source: ParsedImport,
  file: string,
  context: ImportResolutionWorkspace,
  namespace: RustGlobNamespace,
): boolean {
  if (!('importedName' in source)) return true;
  if (!source.targetRaw.includes('::'))
    return unqualifiedImportMayBind(source, file, context, namespace);
  const path = source.targetRaw.split('::').filter(Boolean).map(canonicalRustIdent);
  path.pop();
  const targets = importModules(path, source, file, context);
  if (targets?.length !== 1) return true;
  const at = targets[0];
  const workspace = workspaceFor(context);
  const scope = projections(workspace).modules.get(moduleKey(at.file, at.module));
  if (!scope) return true;
  const name = canonicalRustIdent(source.importedName);
  const named = workspace.importsByScope.get(scope.id);
  const reexports = [...(named?.get(name) ?? []), ...(named?.get('r#' + name) ?? [])];
  if (
    moduleGlobs(at, workspace).length ||
    reexports.some((imp) => unqualifiedImportMayBind(imp, at.file, context, namespace))
  )
    return true;
  if (namespace === 'macro' && !at.module && mayExportMacro(at.file, name, context)) return true;
  const local = scope.bindings.get(name)?.filter((entry) => entry.origin === 'local');
  return (
    (!local?.length && !reexports.length) ||
    !!local?.some((entry) =>
      rustWildcardCollisionNamespaces(
        entry.def,
        file,
        context,
        source.declaredAtScope,
        source,
      ).includes(namespace),
    )
  );
}

/** Whether a glob of this module can claim the requested name in the lookup namespace. */
function moduleBindsName(
  at: PublishedGlobs,
  name: string,
  viewer: string,
  imported: ParsedImport,
  context: ImportResolutionWorkspace,
  namespace: RustGlobNamespace,
): boolean {
  const workspace = workspaceFor(context);
  const scope = projections(workspace).modules.get(moduleKey(at.file, at.module));
  if (scope === undefined) return true;
  const named = workspace.importsByScope.get(scope.id);
  const visible = (restriction: string | undefined) =>
    rustRestrictionAdmits(
      restriction,
      at.file,
      viewer,
      context,
      imported.declaredAtScope,
      imported,
    );
  return (
    scope.bindings
      .get(name)
      ?.some(
        (binding) =>
          binding.origin === 'local' &&
          rustWildcardCollisionNamespaces(
            binding.def,
            viewer,
            context,
            imported.declaredAtScope,
            imported,
          ).includes(namespace),
      ) === true ||
    [name, 'r#' + name].some((spelling) =>
      named
        ?.get(spelling)
        ?.some(
          (source) =>
            visible(source.restrictedVisibility) &&
            importMayBindMacroName(source, at.file, context, namespace),
        ),
    ) ||
    (namespace === 'macro' && at.module === '' && mayExportMacro(at.file, name, context))
  );
}

/**
 * Whether the glob `source`, written in `from`, can export names this index does not declare:
 * `classify` calls it opaque, or the module it names republishes (`pub use m::*`, transitively,
 * as far as the module that wrote each glob can see them) a glob that is opaque. With `name`, also
 * whether a module it reaches declares or imports that name. A glob of an enum exports its
 * variants only. A module found by path is read as such; one that is not (a crate of the
 * workspace) is read as the root module of the file the index resolved the glob to, and a glob
 * with no such file is opaque. A glob reached twice (a cycle of re-exports) is read once.
 */
export function rustGlobIsOpaque(
  source: ParsedImport,
  from: string,
  context: ImportResolutionWorkspace,
  classify: (glob: ParsedImport) => RustGlobExports,
  name?: string,
  namespace: RustGlobNamespace = 'macro',
): boolean {
  const workspace = workspaceFor(context);
  const stack = [{ glob: source, from }];
  const seen = new Set<ParsedImport>();
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (seen.has(next.glob) || workspace.inlineGlobs.get(next.glob)?.variants) continue;
    seen.add(next.glob);
    const exports = classify(next.glob);
    if (exports === 'closed') continue;
    if (exports === 'opaque') return true;
    const path = next.glob.targetRaw.split('::').filter(Boolean).map(canonicalRustIdent);
    const modules = importModules(path, next.glob, next.from, context);
    const published = publishedGlobs(modules, exports.target, workspace);
    if (!published) return true;
    if (
      name !== undefined &&
      published.some((at) => moduleBindsName(at, name, from, source, context, namespace))
    )
      return true;
    // The importer sees a published glob by the glob's own boundary; the path that picks the
    // declaring module is the importer's own only for the globs of the module it names.
    stack.push(...visiblePublished(published, from, source, context, next.glob === source));
  }
  return false;
}

function uniqueTargets(targets: readonly string[]): RustImportTarget {
  const unique = [...new Set(targets)];
  if (unique.length > 1) return unique;
  return unique[0] ?? null;
}

function hasValueHomonym(workspace: ImportWorkspace, at: RustImportModule, name: string): boolean {
  const scope = projections(workspace).modules.get(moduleKey(at.file, at.module));
  return [name, 'r#' + name].some((spelling) =>
    scope?.bindings
      .get(spelling)
      ?.some(({ origin, def }) => origin === 'local' && def.type !== 'Namespace'),
  );
}

/** The declaration of an out-of-line module is a Namespace in its parent.
 * If the selected source is ignored, the parent cannot stand in for it. */
function declaresFileModule(
  workspace: ImportWorkspace,
  at: RustImportModule,
  name: string,
): boolean {
  const file = workspace.files.get(at.file);
  if (!file || !definitionsNamed(name, at.file, workspace).some((def) => def.type === 'Namespace'))
    return false;
  return (
    rustMacroFactsOf(file).moduleDeclarations?.some(
      (item) => item.owner === at.module && item.name === name && !item.inline,
    ) === true
  );
}

function targetFiles(target: RustImportTarget): readonly string[] {
  if (typeof target === 'string') return [target];
  return target ?? [];
}

function visibleNamedItem(
  at: RustImportModule,
  name: string,
  from: string,
  source: ParsedImport,
  context: ImportResolutionWorkspace,
): boolean {
  const items = inlineProjection(context).named(at, name);
  return items.some((item) => itemAdmitted(item, from, source.declaredAtScope, source, context));
}

function itemAdmitted(
  item: ImportItem,
  viewer: string,
  scope: string | undefined,
  source: ParsedImport | undefined,
  context: ImportResolutionWorkspace,
): boolean {
  const namespaces = rustWildcardCollisionNamespaces(item.def, viewer, context, scope, source);
  if (!namespaces.some((ns) => item.namespaces === undefined || item.namespaces.includes(ns)))
    return false;
  return (item.restrictions ?? []).every((r) =>
    rustRestrictionAdmits(r.visibility, r.filePath, viewer, context, scope, source),
  );
}

/** An E0761 conflict belongs to one declaration. Two Cargo targets may
 * deliberately select different spellings of the same module name. */
function hasModuleConflict(locations: readonly RustModuleLocation[]): boolean {
  return locations.some((at) => at.conflicting);
}

/** An explicit path to an omitted file is still a declaration. Its absence
 * cannot authorize a layout guess or a glob from the other spelling. */
function missingModule(
  segments: readonly string[],
  source: ParsedImport,
  from: string,
  context: ImportResolutionWorkspace,
): boolean {
  return rustMissingModule(
    from,
    rustInlineScopePath(source.declaredAtScope, context.parsedFiles),
    segments,
    source.targetRaw.startsWith('::'),
    context,
  );
}

/** A glob rejected for E0761 or an unscanned source cannot authorize a later
 * bare-name guess. A path attribute can legitimately select one owner. */
export function rustImportHasConflictingOwners(
  source: ParsedImport,
  from: string,
  context: ImportResolutionWorkspace,
): boolean {
  const segments = source.targetRaw.split('::').filter(Boolean).map(canonicalRustIdent);
  const locations = importModules(segments, source, from, context);
  if (!locations?.length) return missingModule(segments, source, from, context);
  return (
    hasModuleConflict(locations) || locations.every((at) => !context.allFilePaths.has(at.file))
  );
}

/** Different Cargo roots may point to different files. An inline import
 * projection needs one specific scope within its file. */
function ambiguousNamedParent(parent: readonly RustImportModule[]): boolean {
  if (hasModuleConflict(parent)) return true;
  const inline = parent.find((at) => at.module !== '');
  return (
    inline !== undefined &&
    parent.some((at) => at.file !== inline.file || at.module !== inline.module)
  );
}

function exactNamed(
  segments: readonly string[],
  from: string,
  source: ParsedImport & { importedName: string },
  context: ImportResolutionWorkspace,
): { target: RustImportTarget } | undefined {
  const path = segments.slice(0, -1);
  const parent = importModules(path, source, from, context);
  if (!parent?.length && missingModule(path, source, from, context)) return { target: null };
  if (
    parent === undefined ||
    (parent.length === 0 &&
      rustUsesRelativeImportPaths(context.resolutionConfig, from) === undefined)
  )
    return undefined;
  if (ambiguousNamedParent(parent)) return { target: null };
  const config = context.resolutionConfig;
  if (
    config instanceof RustLayoutCrateName &&
    segments[0] === config.name &&
    !parent.some((at) =>
      visibleNamedItem(at, canonicalRustIdent(source.importedName), from, source, context),
    )
  )
    return { target: null };
  const modules = importModules(segments, source, from, context) ?? [];
  if (hasModuleConflict(modules)) return { target: null };
  // A file module is itself an importable entity. Its parent can declare a
  // value of that same name, in which case both files are real targets.
  const children = modules.filter((at) => at.module === '').map((at) => at.file);
  const targets = new Set(children.filter((file) => context.allFilePaths.has(file)));
  const workspace = workspaceFor(context);
  const name = canonicalRustIdent(source.importedName);
  for (const at of parent) {
    const external =
      children.length > 0 || (modules.length === 0 && declaresFileModule(workspace, at, name));
    if (external && !hasValueHomonym(workspace, at, name)) continue;
    for (const file of targetFiles(namedModuleTarget(at, source, from, context))) targets.add(file);
  }
  return { target: uniqueTargets([...targets]) };
}

const enumSurfaces = new WeakMap<ParsedFile, ReadonlyMap<string, InlineGlob>>();
function enumSurface(file: ParsedFile, id: string): InlineGlob | undefined {
  const cached = enumSurfaces.get(file);
  if (cached) return cached.get(id);
  const entries = new Map<string, InlineGlob>();
  const byName = new Map<string, Map<string, SymbolDefinition[]>>();
  for (const scope of file.scopes) {
    const owner =
      scope.kind === 'Class' ? scope.ownedDefs.find((def) => def.type === 'Enum') : undefined;
    if (!owner?.qualifiedName) continue;
    const variants = new Map<string, SymbolDefinition[]>();
    byName.set(owner.qualifiedName, variants);
    entries.set(owner.nodeId, { file: file.filePath, scope, variants });
    for (const [name, bindings] of scope.bindings) {
      const members = bindings.filter(
        (binding) => binding.origin === 'local' && binding.def.type === 'Constructor',
      );
      if (members.length > 0)
        variants.set(
          canonicalRustIdent(name),
          members.map((binding) => binding.def),
        );
    }
  }
  for (const def of file.localDefs) {
    if (def.type !== 'Constructor' || !def.qualifiedName) continue;
    const split = def.qualifiedName.lastIndexOf('.');
    byName
      .get(def.qualifiedName.slice(0, split))
      ?.set(canonicalRustIdent(def.qualifiedName.slice(split + 1)), [def]);
  }
  enumSurfaces.set(file, entries);
  return entries.get(id);
}

/** A glob of an enum exposes its variants, each owned by the enum's class scope. */
function enumGlobTarget(
  segments: readonly string[],
  from: string,
  source: ParsedImport,
  context: ImportResolutionWorkspace,
): string | undefined {
  const name = segments.at(-1);
  if (name === undefined) return undefined;
  const parent = importModules(segments.slice(0, -1), source, from, context);
  if (parent?.length !== 1) return undefined;
  const at = parent[0]!;
  const workspace = workspaceFor(context);
  const owners = definitionsNamed(name, at.file, workspace).filter(
    (def) => def.type === 'Enum' && (def.namespacePrefix ?? '').replaceAll('.', '::') === at.module,
  );
  if (owners.length !== 1) return undefined;
  const owner = owners[0]!;
  if (
    rustWildcardCollisionNamespaces(owner, from, context, source.declaredAtScope, source).length ===
    0
  )
    return undefined;
  const file = workspace.files.get(at.file);
  const surface = file && enumSurface(file, owner.nodeId);
  if (!surface) return undefined;
  workspace.inlineGlobs.set(source, surface);
  return at.file;
}

function exactImport(
  segments: readonly string[],
  from: string,
  source: ParsedImport,
  context: ImportResolutionWorkspace,
): { target: RustImportTarget } | undefined {
  const head = segments[0];
  if (head === undefined) return undefined;
  if (
    !source.targetRaw.startsWith('::') &&
    !LAYOUT_PATH_HEADS.has(head) &&
    lexicalPathBlocked(head, source, from, workspaceFor(context))
  )
    return { target: null };
  if (
    rustAmbiguousLayoutCrate(
      head,
      from,
      rustInlineScopePath(source.declaredAtScope, context.parsedFiles),
      source.targetRaw.startsWith('::'),
      context,
    )
  )
    return { target: null };
  if (source.kind !== 'wildcard')
    return 'importedName' in source ? exactNamed(segments, from, source, context) : undefined;
  return exactWildcard(segments, from, source, context);
}

function exactWildcard(
  segments: readonly string[],
  from: string,
  source: ParsedImport,
  context: ImportResolutionWorkspace,
): { target: RustImportTarget } | undefined {
  let at = importModules(segments, source, from, context);
  if (!at?.length) {
    const enumTarget = enumGlobTarget(segments, from, source, context);
    if (enumTarget !== undefined) return { target: enumTarget };
    if (missingModule(segments, source, from, context)) return { target: null };
  }
  if (at === undefined && !source.targetRaw.startsWith('::')) {
    at = importModules(['self', ...segments], source, from, context);
    if (at?.length === 0) return undefined;
  }
  if (at === undefined) return undefined;
  if (hasModuleConflict(at)) return { target: null };
  const inline = at.filter((location) => location.module !== '');
  if (inline.length > 0) {
    if (!at.every((entry) => entry.file === inline[0]!.file && entry.module === inline[0]!.module))
      return { target: null };
    rememberModule(workspaceFor(context), source, inline[0]!);
  }
  return {
    target: uniqueTargets(
      at.filter((entry) => context.allFilePaths.has(entry.file)).map((entry) => entry.file),
    ),
  };
}

function onlyModuleItems(
  definitions: readonly SymbolDefinition[],
  workspace: ImportWorkspace,
): boolean {
  return definitions.every((def) => workspace.fileModuleItems.has(def.nodeId));
}

/**
 * `use m::x` of a module `x` that `m` also gives an item, `pub mod x;` beside
 * `pub fn x()`: the module's file and `m`'s file, whose items of the name the
 * finalizer binds whole; null for any other target. Only a named import, and
 * only when every def of `x` in `m`'s file is such an item.
 */
function moduleHomonymTargets(
  target: RustImportTarget,
  parent: RustImportTarget,
  name: string | undefined,
  context: ImportResolutionContext | undefined,
): readonly string[] | null {
  const imported = context?.parsedImport;
  if (typeof target !== 'string' || typeof parent !== 'string' || name === undefined) return null;
  if (imported === undefined || !['named', 'alias', 'reexport'].includes(imported.kind)) {
    return null;
  }
  // The module's own file, not a prefix `resolveModulePath` fell back to. A
  // crate rooted at the repository root keeps it there (`gear.rs`).
  const file = `/${target}`;
  if (!file.endsWith(`/${name}.rs`) && !file.endsWith(`/${name}/mod.rs`)) return null;
  const workspace = workspaceFor(context!);
  const defs = workspace.definitionsByFile.get(parent)?.get(name) ?? [];
  const homonym = defs.some((def) => def.type !== 'Namespace') && onlyModuleItems(defs, workspace);
  return homonym ? [target, parent] : null;
}

/**
 * Whether the file layout makes `file` a crate root. `lib.rs`, `main.rs` and,
 * outside `src/`, a build script's `build.rs` are roots unless the parent module file declares
 * them: `lib` and `main` are ordinary module names, so `src/a/lib.rs` is the
 * module `a::lib` when `src/a.rs` or `src/a/mod.rs` says `mod lib;`. Without
 * Cargo metadata a `#[path]` module is not visible here; the Cargo-aware walk
 * models it.
 */
function isLayoutCrateRoot(file: string, workspace: ImportWorkspace, files: ReadonlySet<string>) {
  const slash = file.lastIndexOf('/');
  const name = file.slice(slash + 1);
  if (!LAYOUT_ROOT_NAMES.includes(name)) return false;
  // A build script sits beside its manifest; `src/build.rs` is a module.
  if (name === 'build.rs' && findSrcRoot(file) !== '') return false;
  if (slash === -1) return true;
  const dir = file.slice(0, slash);
  const parent = firstExisting([joinPath(dir, 'mod.rs'), `${dir}.rs`], files);
  const moduleScope = parent === null ? undefined : workspace.files.get(parent)?.moduleScope;
  const declared = (
    workspace.scopes.get(moduleScope ?? '')?.bindings.get(name.slice(0, -3)) ?? []
  ).some((binding) => binding.origin === 'local' && binding.def.type === 'Namespace');
  return !declared;
}

/**
 * The crate root `file` belongs to by the file layout, for a file outside any
 * `src/`: the nearest crate root in its directory or above (`[lib] path =
 * "custom/lib.rs"`). Null where there is none.
 */
export function rustNearestLayoutCrateRoot(
  file: string,
  context: ImportResolutionContext,
  files: ReadonlySet<string>,
): string | null {
  const workspace = workspaceFor(context);
  let dir = file.replaceAll('\\', '/');
  do {
    dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/')));
    const [root] = layoutRootsIn(dir, workspace, files);
    if (root !== undefined) return root;
  } while (dir !== '');
  return null;
}

const LAYOUT_ROOT_NAMES: readonly string[] = ['lib.rs', 'main.rs', 'build.rs'];

/** The files of `dir` that the layout makes crate roots, in precedence order. */
function layoutRootsIn(
  dir: string,
  workspace: ImportWorkspace,
  files: ReadonlySet<string>,
): readonly string[] {
  return LAYOUT_ROOT_NAMES.map((name) => joinPath(dir, name)).filter(
    (root) => files.has(root) && isLayoutCrateRoot(root, workspace, files),
  );
}

/** Directory holding a file module's child modules (`a/b.rs` → `a/b`). */
function childModuleDir(file: string, isCrateRoot: boolean): string {
  const slash = file.lastIndexOf('/');
  if (isCrateRoot || file.slice(slash + 1) === 'mod.rs') {
    return slash === -1 ? '' : file.slice(0, slash);
  }
  return file.slice(0, -'.rs'.length);
}

function firstExisting(candidates: readonly string[], files: ReadonlySet<string>): string | null {
  return candidates.find((file) => files.has(file)) ?? null;
}

const joinPath = (dir: string, name: string): string => (dir === '' ? name : `${dir}/${name}`);

/** A file module and the directory holding its child modules. */
interface LayoutModule {
  readonly file: string | null;
  readonly dir: string;
}

/** The file module `super` names from `at`; `null` above a crate root. */
function layoutParent(
  at: LayoutModule,
  workspace: ImportWorkspace,
  files: ReadonlySet<string>,
): LayoutModule | null {
  if (at.file === null || at.dir === '' || isLayoutCrateRoot(at.file, workspace, files)) {
    return null;
  }
  const dir = at.dir.slice(0, Math.max(0, at.dir.lastIndexOf('/')));
  return { file: moduleFileIn(dir, workspace, files), dir };
}

/** The file of the module whose child modules sit in `dir`, if it has one. */
function moduleFileIn(dir: string, workspace: ImportWorkspace, files: ReadonlySet<string>) {
  const roots = layoutRootsIn(dir, workspace, files);
  return firstExisting(
    [joinPath(dir, 'mod.rs'), ...roots, ...(dir === '' ? [] : [`${dir}.rs`])],
    files,
  );
}

const LAYOUT_PATH_HEADS = new Set(['self', 'super', 'crate']);

/**
 * The module a `self`/`super`/`crate` glob path names by the file layout, as
 * {@link fileLayoutGlobTarget} reads it, inline `mod` blocks included;
 * `undefined` for a file outside the workspace.
 */
function layoutGlobLocation(
  segments: readonly string[],
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  context: ImportResolutionContext,
): LayoutLocation | null | undefined {
  const head = segments[0];
  const workspace = workspaceFor(context);
  const parsed = workspace.files.get(fromFile);
  if (parsed === undefined) return undefined;
  const from = fromFile.replaceAll('\\', '/');
  const srcRoot = findSrcRoot(from);
  const crateRoot = [joinPath(srcRoot, 'lib.rs'), joinPath(srcRoot, 'main.rs')];
  const outsideSrc =
    srcRoot === '' ? rustNearestLayoutCrateRoot(from, context, allFilePaths) : null;
  const startFile = head === 'crate' ? outsideSrc : from;
  const start =
    startFile === null
      ? { file: firstExisting(crateRoot, allFilePaths), dir: srcRoot }
      : layoutModuleOf(startFile, workspace, allFilePaths);
  const inline =
    head === 'crate'
      ? ''
      : workspace.moduleOf(context.parsedImport?.declaredAtScope ?? parsed.moduleScope);
  const path = head === 'super' ? segments : segments.slice(1);
  return walkLayoutModule(start, path, inline, workspace, allFilePaths);
}

/** `file`'s own module: the file and the directory of its child modules. */
function layoutModuleOf(
  file: string,
  workspace: ImportWorkspace,
  files: ReadonlySet<string>,
): LayoutModule {
  return { file, dir: childModuleDir(file, isLayoutCrateRoot(file, workspace, files)) };
}

/**
 * A named `self::…`/`super::…` import read off the file layout, as
 * {@link fileLayoutGlobTarget} reads a glob: the item's module file, and with it
 * the file of a module of the item's name (`pub mod gear;` beside `pub fn
 * gear()`), whose namespaces bind together. `undefined` where the walk meets an
 * inline module or no file, for the legacy resolution to answer.
 */
function layoutNamedTarget(
  segments: readonly string[],
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  context: ImportResolutionContext,
): string | readonly string[] | undefined {
  const imported = context.parsedImport;
  if (imported === undefined || !['named', 'alias', 'reexport'].includes(imported.kind)) {
    return undefined;
  }
  const workspace = workspaceFor(context);
  const parsed = workspace.files.get(fromFile);
  if (parsed === undefined) return undefined;
  const start = layoutModuleOf(fromFile.replaceAll('\\', '/'), workspace, allFilePaths);
  const inline = workspace.moduleOf(imported.declaredAtScope ?? parsed.moduleScope);
  const path = segments[0] === 'super' ? segments : segments.slice(1);
  if (path.length === 0 || path.at(-1) === 'super') return undefined;
  const parent = walkLayout(start, path.slice(0, -1), inline, workspace, allFilePaths);
  if (parent === null) return undefined;
  const target = walkLayout(start, path, inline, workspace, allFilePaths);
  if (target === null) return parent;
  return moduleHomonymTargets(target, parent, path.at(-1), context) ?? target;
}

/** The file module `path` names from `start` ({@link walkLayoutModule}); `null` if inline or none. */
function walkLayout(
  start: LayoutModule,
  path: readonly string[],
  inline: string,
  workspace: ImportWorkspace,
  files: ReadonlySet<string>,
): string | null {
  const location = walkLayoutModule(start, path, inline, workspace, files);
  return location?.module === '' ? location.file : null;
}

/** A module the layout walk reaches: its file and the inline `mod` blocks (`a::b`) in it. */
interface LayoutLocation {
  readonly file: string;
  readonly module: string;
}

/**
 * The module `path` names from `start`, whose glob sits in the inline `mod`
 * blocks `inline` (`a::b`): `super` first leaves those blocks, then steps up
 * file modules, a directory without a module file being a block of a file
 * above (`src/host/inner/` is `mod inner { … }` in `src/host.rs`). A segment
 * names a child file module, else an inline block. `null` where neither answers.
 */
function walkLayoutModule(
  start: LayoutModule,
  path: readonly string[],
  inline: string,
  workspace: ImportWorkspace,
  files: ReadonlySet<string>,
): LayoutLocation | null {
  const blocks = inline.split('::').filter(Boolean);
  let at: LayoutModule | null = start;
  let climbs = 0;
  while (path[climbs] === 'super') {
    climbs++;
    if (blocks.pop() !== undefined) continue;
    const parent = enclosingLayoutModule(at, workspace, files);
    if (parent === null) return null;
    at = parent.at;
    blocks.push(...parent.blocks);
  }
  const rest = path.slice(climbs);
  for (const segment of rest) {
    if (at.file === null) return null;
    const dir = [at.dir, ...blocks, segment].filter(Boolean).join('/');
    const file = firstExisting([`${dir}.rs`, joinPath(dir, 'mod.rs')], files);
    if (
      file === null &&
      inlineModuleScope(workspace, at.file, [...blocks, segment]) !== undefined
    ) {
      blocks.push(segment);
    } else {
      at = { file, dir };
      blocks.length = 0;
    }
  }
  return at.file === null ? null : { file: at.file, module: blocks.join('::') };
}

/** The next file or inline module a leading `super` would enter. */
function enclosingLayoutModule(
  at: LayoutModule,
  workspace: ImportWorkspace,
  files: ReadonlySet<string>,
): { readonly at: LayoutModule; readonly blocks: readonly string[] } | null {
  const parent = layoutParent(at, workspace, files);
  if (parent === null) return null;
  return parent.file === null
    ? inlineOwner(parent.dir, workspace, files)
    : { at: parent, blocks: [] };
}

/** The file and inline blocks a module directory without a module file stands for. */
function inlineOwner(
  dir: string,
  workspace: ImportWorkspace,
  files: ReadonlySet<string>,
): { readonly at: LayoutModule; readonly blocks: readonly string[] } | null {
  const blocks: string[] = [];
  let parent = dir;
  while (parent !== '') {
    const slash = parent.lastIndexOf('/');
    blocks.unshift(parent.slice(slash + 1));
    parent = slash === -1 ? '' : parent.slice(0, slash);
    const file = moduleFileIn(parent, workspace, files);
    if (file === null) continue;
    return inlineModuleScope(workspace, file, blocks) === undefined
      ? null
      : { at: { file, dir: parent }, blocks };
  }
  return null;
}

/** The scope of the inline `mod` blocks `module` of `file`, outside any fn body. */
function inlineModuleScope(
  workspace: ImportWorkspace,
  file: string,
  module: readonly string[],
): Scope | undefined {
  return projections(workspace).modules.get(
    moduleKey(file, module.map(canonicalRustIdent).join('::')),
  );
}

/** A namespace's own binding is not a declaration of a child module. */
function localModuleCount(scope: Scope, name: string): number {
  const ownNamespace =
    scope.kind === 'Namespace'
      ? scope.ownedDefs.find((def) => def.type === 'Namespace')?.nodeId
      : undefined;
  const declarations = new Set<string>();
  for (const { origin, def } of scope.bindings.get(name) ?? []) {
    if (origin === 'local' && def.type === 'Namespace' && def.nodeId !== ownNamespace)
      declarations.add(def.nodeId);
  }
  return declarations.size;
}

/** Resolve a bare use of a module in the nearest scope that declares it. */
function relativeDeclarationOwner(
  scope: Scope | undefined,
  name: string,
  workspace: ImportWorkspace,
): string | null | undefined {
  const visited = new Set<string>();
  while (scope !== undefined && !visited.has(scope.id)) {
    visited.add(scope.id);
    const count = localModuleCount(scope, name);
    if (count > 0) return count === 1 ? moduleOf(workspace, scope.id) : null;
    scope = scope.parent === null ? undefined : workspace.scopes.get(scope.parent);
  }
  return undefined;
}

/** A declared module is evidence; a similarly named file elsewhere is not. */
function declaredRelativeTarget(
  segments: readonly string[],
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  resolutionConfig: unknown,
  context: ImportResolutionContext,
): { readonly target: RustImportTarget } | undefined {
  const workspace = workspaceFor(context);
  const parsed = workspace.files.get(fromFile);
  if (parsed === undefined) return undefined;
  const scope = workspace.scopes.get(context.parsedImport?.declaredAtScope ?? parsed.moduleScope);
  const owner = relativeDeclarationOwner(scope, segments[0], workspace);
  if (owner === undefined) return undefined;
  if (owner === null) return { target: null };
  // A single-segment use has no parent for exactNamed to visit. Resolve
  // the local declaration before considering either file layout.
  if (segments.length === 1) {
    const locations = rustModuleLocations(fromFile, owner, ['self', ...segments], false, {
      parsedFiles: context.parsedFiles,
      allFilePaths,
      resolutionConfig,
    });
    if (locations?.every((at) => at.module === '')) {
      if (hasModuleConflict(locations)) return { target: null };
      const files = locations.map((at) => at.file).filter((file) => allFilePaths.has(file));
      // The same use can import both the module and a local function in the value namespace.
      if (
        hasValueHomonym(
          workspace,
          { file: fromFile, module: owner },
          canonicalRustIdent(segments[0]),
        )
      )
        files.push(fromFile);
      return { target: uniqueTargets(files) };
    }
  }
  const inline = owner.split('::').filter(Boolean);
  return {
    target: relativeModuleFiles(fromFile, [...inline, ...segments], allFilePaths, resolutionConfig),
  };
}

function relativeModuleFiles(
  fromFile: string,
  modulePath: string[],
  files: ReadonlySet<string>,
  config: unknown,
): RustImportTarget {
  const from = fromFile.replaceAll('\\', '/');
  const slash = from.lastIndexOf('/');
  const directory = slash === -1 ? '' : from.slice(0, slash);
  const filename = from.slice(slash + 1);
  const ownsDirectory =
    ['lib.rs', 'main.rs', 'mod.rs'].includes(filename) ||
    rustIsExclusiveCargoRoot(config, fromFile);
  const base = ownsDirectory ? directory : from.replace(/\.rs$/, '');
  const target = resolveModulePath(modulePath, base, files);
  if (ownsDirectory || rustUsesRelativeImportPaths(config, fromFile) !== undefined) return target;
  // A standalone source may be a custom crate root; retain both supported layouts.
  return uniqueTargets([
    ...targetFiles(target),
    ...targetFiles(resolveModulePath(modulePath, directory, files)),
  ]);
}

/**
 * Resolve a Rust `use` import path to a repo-relative file path.
 *
 * Rust module resolution rules:
 *   - `crate::foo::bar` → `src/foo/bar.rs` or `src/foo/bar/mod.rs`
 *   - `super::foo` → parent directory's `foo.rs` or `foo/mod.rs`
 *   - `self::foo` → same directory's `foo.rs` or `foo/mod.rs`
 *   - External crate imports (no `crate::`/`super::`/`self::`) → null
 */
export function resolveRustImportTarget(
  targetRaw: string,
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  resolutionConfig?: unknown,
  context?: ImportResolutionContext,
): RustImportTarget {
  const segments = targetRaw.split('::').filter(Boolean).map(canonicalRustIdent);
  if (segments.length === 0) return null;
  const source = context?.parsedImport;
  if (source && context) {
    const exact = exactImport(segments, fromFile, source, {
      parsedFiles: context.parsedFiles,
      allFilePaths,
      resolutionConfig,
    });
    if (exact !== undefined) return exact.target;
  }
  const fromNormalized = fromFile.replaceAll('\\', '/');
  if (segments[0] === 'crate')
    return legacyCrateTarget(segments, fromNormalized, allFilePaths, context);
  if (segments[0] === 'super' || segments[0] === 'self')
    return legacyRelativeTarget(segments, fromNormalized, allFilePaths, context);
  return legacyExternalTarget(
    targetRaw,
    segments,
    fromFile,
    allFilePaths,
    resolutionConfig,
    context,
  );
}

function legacyCrateTarget(
  segments: string[],
  fromNormalized: string,
  allFilePaths: ReadonlySet<string>,
  context?: ImportResolutionContext,
): RustImportTarget {
  const cratePath = segments.slice(1);
  const srcRoot = findSrcRoot(fromNormalized);
  const target = resolveModulePath(cratePath, srcRoot, allFilePaths);
  const root = firstExisting(
    [joinPath(srcRoot, 'lib.rs'), joinPath(srcRoot, 'main.rs')],
    allFilePaths,
  );
  // `crate::X` with no module file for X names an item the crate root
  // declares or re-exports (`pub use a::X;` in lib.rs) — #821 — or a
  // `#[macro_export]` macro of the crate.
  if (target === null && cratePath.length === 1) {
    const [name] = cratePath;
    const macros =
      root === null || context === undefined || name === undefined
        ? []
        : exportedMacrosOf(root, name, {
            parsedFiles: context.parsedFiles,
            allFilePaths,
            resolutionConfig: undefined,
          });
    const [only, ...more] = [...new Set(macros.map((def) => def.filePath))];
    if (only === undefined) return root;
    return more.length === 0 ? only : [only, ...more];
  }
  const parent =
    cratePath.length === 1
      ? root
      : resolveModulePath(cratePath.slice(0, -1), srcRoot, allFilePaths);
  return moduleHomonymTargets(target, parent, cratePath.at(-1), context) ?? target;
}

function legacyRelativeTarget(
  segments: string[],
  fromNormalized: string,
  allFilePaths: ReadonlySet<string>,
  context?: ImportResolutionContext,
): RustImportTarget {
  const fromDir = fromNormalized.includes('/')
    ? fromNormalized.slice(0, fromNormalized.lastIndexOf('/'))
    : '';
  const layout =
    context === undefined
      ? undefined
      : layoutNamedTarget(segments, fromNormalized, allFilePaths, context);
  if (layout !== undefined) return layout;
  let baseDir = fromDir;
  if (segments[0] === 'super') {
    baseDir = fromDir.includes('/') ? fromDir.slice(0, fromDir.lastIndexOf('/')) : '';
  }
  const restPath = segments.slice(1);
  const target = resolveModulePath(restPath, baseDir, allFilePaths);
  const parent =
    restPath.length > 1 ? resolveModulePath(restPath.slice(0, -1), baseDir, allFilePaths) : null;
  return moduleHomonymTargets(target, parent, restPath.at(-1), context) ?? target;
}

function legacyExternalTarget(
  targetRaw: string,
  segments: string[],
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  resolutionConfig?: unknown,
  context?: ImportResolutionContext,
): RustImportTarget {
  const relativeMode = rustUsesRelativeImportPaths(resolutionConfig, fromFile);
  const relative =
    relativeMode !== false && !targetRaw.startsWith('::') && context !== undefined
      ? declaredRelativeTarget(segments, fromFile, allFilePaths, resolutionConfig, context)
      : undefined;
  // Standalone sources have no edition receipt. Prefer a declared local module,
  // matching modern Rust; context-free callers keep their legacy resolution.
  if (relative !== undefined && relativeMode !== null) return relative.target;

  // External crate — try workspace-level resolution
  const workspaceResult = resolveWorkspaceCrate(segments, allFilePaths);
  const legacyTarget =
    workspaceResult ?? resolveModulePath(segments, findSrcRoot(fromFile), allFilePaths);
  if (relative === undefined) return legacyTarget;
  // A file shared by 2015 and modern targets has both interpretations. Keep
  // every possible target instead of selecting an edition by visitation order.
  return uniqueTargets([...targetFiles(relative.target), ...targetFiles(legacyTarget)]);
}

function findSrcRoot(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const srcIdx = normalized.lastIndexOf('/src/');
  if (srcIdx !== -1) return normalized.slice(0, srcIdx + 4); // includes trailing /src
  if (normalized.startsWith('src/')) return 'src';
  return '';
}

function resolveModulePath(
  pathSegments: string[],
  baseDir: string,
  allFilePaths: ReadonlySet<string>,
): RustImportTarget {
  if (pathSegments.length === 0) return firstExisting([joinPath(baseDir, 'mod.rs')], allFilePaths);
  // A final component can be an item or an inline module: use the longest
  // file prefix of the path, preserving file.rs before file/mod.rs.
  for (let count = pathSegments.length; count > 0; count--) {
    const prefix = joinPath(baseDir, pathSegments.slice(0, count).join('/'));
    const target = firstExisting([`${prefix}.rs`, joinPath(prefix, 'mod.rs')], allFilePaths);
    if (target !== null) return target;
  }
  return null;
}

function resolveWorkspaceCrate(
  segments: string[],
  allFilePaths: ReadonlySet<string>,
): string | null {
  const crateName = segments[0];
  const restSegments = segments.slice(1);

  const candidates = [
    restSegments.length > 0
      ? `${crateName}/src/${restSegments.join('/')}.rs`
      : `${crateName}/src/lib.rs`,
    restSegments.length > 0
      ? `${crateName}/src/${restSegments.join('/')}/mod.rs`
      : `${crateName}/src/lib.rs`,
  ];

  for (const candidate of candidates) {
    if (allFilePaths.has(candidate)) return candidate;
  }

  return null;
}

export interface RustResolveContext {
  readonly fromFile: string;
  readonly allFilePaths: ReadonlySet<string>;
}
