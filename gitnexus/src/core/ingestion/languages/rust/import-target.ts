import type { ParsedFile, ParsedImport, Scope, SymbolDefinition } from 'gitnexus-shared';
import type { ImportResolutionContext } from '../../scope-resolution/contract/scope-resolver.js';
import {
  rustCargoImportedModules,
  rustIsExclusiveCargoRoot,
  rustUsesRelativeImportPaths,
} from './cargo-targets.js';
import { rustRestrictionAdmits } from './simple-hooks.js';
import type { RustMacroFacts } from './captures.js';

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
    const globs = new Map<string, ParsedImport[]>();
    const restrictedGlobs = new Map<string, ParsedImport[]>();
    globReexportsByFile.set(file.filePath, globs);
    restrictedGlobsByFile.set(file.filePath, restrictedGlobs);
    for (const imp of file.parsedImports) {
      if (imp.kind !== 'wildcard') continue;
      const scope = imp.declaredAtScope ?? file.moduleScope;
      const owner = scopes.get(scope);
      if (owner?.kind !== 'Module' && owner?.kind !== 'Namespace') continue;
      const byModule = imp.reexportsName === false ? restrictedGlobs : globs;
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
  keep: (fact: RustMacroFacts['macros'][number]) => boolean = () => true,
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

/**
 * The `#[macro_export]` macros named `name` (any name when absent) of the crate
 * `root` is the layout root of: `crate::name` there names them.
 */
function exportedMacrosOf(
  root: string,
  name: string | undefined,
  workspace: ImportWorkspace,
  files: ReadonlySet<string>,
): readonly SymbolDefinition[] {
  const defs =
    name === undefined
      ? [...workspace.exportedMacros.values()].flat()
      : (workspace.exportedMacros.get(name) ?? []);
  return defs.filter((def) => layoutCrateRootOf(def.filePath, workspace, files) === root);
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

/** `#[macro_export]` macros named `name` of `root`'s crate. */
export function rustCrateMacros(
  root: string,
  name: string,
  context: ImportResolutionContext,
  files: ReadonlySet<string>,
): readonly SymbolDefinition[] {
  return exportedMacrosOf(root, name, workspaceFor(context), files);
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
): readonly string[] {
  const workspace = workspaceFor({ parsedFiles });
  const file = workspace.filesByModuleScope.get(targetModuleScope);
  if (file === undefined) return [];
  const definitions = workspace.definitionsByFile.get(file.filePath);
  const reexports = workspace.reexportsByFile.get(file.filePath);
  const globReexports = workspace.globReexportsByFile.get(file.filePath)?.get('') ?? [];
  const files = new Set(workspace.files.keys());
  const rootMacros = exportedMacrosOf(file.filePath, undefined, workspace, files).map(
    (def) => def.qualifiedName?.split('.').pop() ?? '',
  );
  const names = availableNames.filter((name) => {
    const defs = definitions?.get(name);
    return (
      defs === undefined ||
      defs.some((def) => workspace.fileModuleItems.has(def.nodeId)) ||
      globReexports.length > 0 ||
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
  const defs = workspace.definitionsByFile.get(file.filePath)?.get(name) ?? [];
  const files = new Set(workspace.files.keys());
  return [
    ...defs.filter((def) => workspace.fileModuleItems.has(def.nodeId)),
    ...exportedMacrosOf(file.filePath, name, workspace, files),
  ];
}

/**
 * What a glob of an inline `mod` binds (`FinalizeHooks.wildcardItems`): the
 * module's own items. In the host file, an item private to the module
 * (`self::inner`) is visible only inside it; for another file the shared
 * visibility check (`rustWildcardCollisionNamespaces`) decides. `undefined` for
 * a glob `resolveRustImportTarget` did not resolve to an inline module.
 */
export function rustWildcardItems(
  parsedImport: ParsedImport,
  targetFile: string,
  importingFile: string,
  parsedFiles: readonly ParsedFile[],
): ReadonlyMap<string, readonly SymbolDefinition[]> | undefined {
  const workspace = workspaceFor({ parsedFiles });
  const inline = workspace.inlineGlobs.get(parsedImport);
  if (inline?.file !== targetFile) return undefined;
  const importer =
    importingFile === targetFile
      ? workspace.moduleOf(
          parsedImport.declaredAtScope ?? workspace.files.get(importingFile)?.moduleScope ?? '',
        )
      : undefined;
  const items = new Map<string, readonly SymbolDefinition[]>();
  for (const [name, bindings] of inline.scope.bindings) {
    const defs = bindings
      .filter(
        (binding) =>
          binding.origin === 'local' &&
          (importer === undefined || inRestriction(binding.def.restrictedVisibility, importer)),
      )
      .map((binding) => binding.def);
    if (defs.length > 0) items.set(name, defs);
  }
  return items;
}

/** Is the inline module `module` (`a::b`) inside `restriction`, both read from one file's module? */
function inRestriction(restriction: string | undefined, module: string): boolean {
  if (!restriction?.startsWith('self::')) return true;
  const reach = restriction.slice('self::'.length);
  return module === reach || module.startsWith(`${reach}::`);
}

/** Named imports can use Cargo's exact root and #[path] topology. */
function cargoNamedTarget(
  segments: readonly string[],
  targetRaw: string,
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  config: unknown,
  context: ImportResolutionContext,
  visited: ReadonlySet<ParsedImport>,
): { readonly target: string | readonly string[] | null } | undefined {
  const imported = context.parsedImport;
  if (
    imported === undefined ||
    !['named', 'alias', 'reexport'].includes(imported.kind) ||
    !('importedName' in imported)
  )
    return undefined;
  if (rustUsesRelativeImportPaths(config, fromFile) === undefined) return undefined;
  const workspace = workspaceFor(context);
  const parsed = workspace.files.get(fromFile);
  if (parsed === undefined) return undefined;
  if (
    !targetRaw.startsWith('::') &&
    !['crate', '$crate', 'self', 'super'].includes(segments[0] ?? '')
  ) {
    let lexical = workspace.scopes.get(imported.declaredAtScope ?? parsed.moduleScope);
    while (lexical !== undefined) {
      // A lexical alias owns this path head even when its target is unknown.
      // Cargo's extern-prelude name must not bypass that binding.
      if (
        workspace.importsByScope
          .get(lexical.id)
          ?.get(segments[0])
          ?.some((imp) => imp !== imported)
      ) {
        return { target: null };
      }
      const localTypes = (lexical.bindings.get(segments[0]) ?? []).filter(
        (binding) =>
          binding.origin === 'local' &&
          ['Namespace', 'Class', 'Struct', 'Enum', 'Trait', 'TypeAlias', 'Union'].includes(
            binding.def.type,
          ),
      );
      if (localTypes.length > 0) {
        if (localTypes.some((binding) => binding.def.type !== 'Namespace')) return { target: null };
        // Function/block-local modules are not published in Cargo's module tree.
        if (lexical.kind !== 'Module' && lexical.kind !== 'Namespace') return undefined;
        break;
      }
      if (lexical.kind === 'Namespace') break;
      lexical = lexical.parent === null ? undefined : workspace.scopes.get(lexical.parent);
    }
  }
  const owner: string[] = [];
  let scope = workspace.scopes.get(imported.declaredAtScope ?? parsed.moduleScope);
  while (scope !== undefined) {
    if (scope.kind === 'Namespace') {
      const name = scope.ownedDefs
        .find((def) => def.type === 'Namespace')
        ?.qualifiedName?.split('.')
        .pop();
      if (name) owner.unshift(name);
    }
    scope = scope.parent === null ? undefined : workspace.scopes.get(scope.parent);
  }
  const modules = rustCargoImportedModules(
    config,
    fromFile,
    segments.slice(0, -1),
    owner.join('::'),
    targetRaw.startsWith('::'),
  );
  if (modules === undefined) return undefined;
  const candidates = new Set<string>();
  for (const location of modules) {
    if (!allFilePaths.has(location.file)) continue;
    const definitions =
      workspace.definitionsByFile.get(location.file)?.get(imported.importedName) ?? [];
    // The shared finalizer matches a file-wide simple name. A precise module
    // receipt must not let it pick a different namespace or a same-file homonym.
    // File-level items alone (`pub mod x;` beside `pub fn x()`) are one name
    // it binds whole (`rustModuleItemsNamed`).
    if (definitions.length > 1) {
      if (location.module !== '' || !onlyModuleItems(definitions, workspace)) {
        return { target: null };
      }
      candidates.add(location.file);
      continue;
    }
    if (
      definitions.length === 1 &&
      (!workspace.moduleDefinitions.has(definitions[0]!.nodeId) ||
        (definitions[0]!.namespacePrefix ?? '').replaceAll('.', '::') !== location.module)
    )
      continue;
    if (definitions.length === 0) {
      const reexports =
        workspace.reexportsByFile.get(location.file)?.get(imported.importedName) ?? [];
      const macros =
        location.module === ''
          ? exportedMacrosOf(location.file, imported.importedName, workspace, allFilePaths)
          : [];
      if (reexports.length === 0 && macros.length > 0) {
        for (const def of macros) candidates.add(def.filePath);
        continue;
      }
      if (reexports.length === 0) {
        // No def and no named re-export: the name can still arrive through a
        // glob written in this very module (#821).
        const files = globNamedTarget(
          location,
          imported.importedName,
          fromFile,
          allFilePaths,
          config,
          context,
          visited,
        );
        if (files === null) return { target: null };
        for (const file of files) candidates.add(file);
        continue;
      }
      // The closure is file-wide too. Explicit re-exports in the named module
      // are the identity evidence it needs; same-name re-exports in other
      // modules of the file cannot safely be collapsed to one file-wide name.
      // rustc admits two in one module only in different namespaces (E0252),
      // which the closure and the receipts below keep apart.
      const here = reexports.filter((reexport) => reexport.module === location.module);
      if (here.length === 0) continue;
      if (here.length !== reexports.length) return { target: null };
      if (location.module !== '') {
        // Namespace-scoped exports deliberately do not enter the shared
        // file-level closure. Follow these exact receipts instead. A file-only
        // target cannot communicate an alias's changed symbol spelling.
        for (const reexport of here) {
          if (reexport.imported.importedName !== imported.importedName) return { target: null };
          const target = resolveRustImportTarget(
            reexport.imported.targetRaw,
            location.file,
            allFilePaths,
            config,
            { parsedFiles: context.parsedFiles, parsedImport: reexport.imported },
            visited,
          );
          if (target === null) return { target: null };
          for (const file of typeof target === 'string' ? [target] : target) candidates.add(file);
        }
        continue;
      }
    }
    candidates.add(location.file);
  }
  const files = [...candidates];
  return { target: files.length === 0 ? null : files.length === 1 ? files[0] : files };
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
  target: string | readonly string[] | null,
  parent: string | readonly string[] | null,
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
 * Files `name` reaches through the globs written in `location`'s module, for
 * a named import that found no def or named re-export there; `null` refuses.
 *
 * A `pub use …::*` republishes to every importer. A `pub(crate)`, `pub(super)`
 * or private glob republishes only where the glob itself is visible (E0603
 * elsewhere), so only an importer there follows it ({@link visibleRestrictedGlobs}).
 */
function globNamedTarget(
  location: { readonly file: string; readonly module: string },
  name: string,
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  config: unknown,
  context: ImportResolutionContext,
  visited: ReadonlySet<ParsedImport>,
): readonly string[] | null {
  const workspace = workspaceFor(context);
  const follow = (globs: readonly ParsedImport[]) =>
    followGlobs(globs, name, location.file, allFilePaths, config, context, visited);
  const visibility = { parsedFiles: context.parsedFiles, allFilePaths, resolutionConfig: config };
  const published = (
    workspace.globReexportsByFile.get(location.file)?.get(location.module) ?? []
  ).filter((glob) =>
    rustRestrictionAdmits(glob.restrictedVisibility, location.file, fromFile, visibility),
  );
  const hits = follow(
    visibleRestrictedGlobs(location.file, location.module, fromFile, allFilePaths, config, context),
  );
  // File-level `pub use …::*` are edges of the shared re-export closure, which
  // follows chains and cycles and refuses glob-vs-glob collisions. The module
  // is the target only if one of them can supply `name`.
  if (hits.size === 0 && location.module === '') {
    const opaque = (glob: ParsedImport) =>
      resolveRustImportTarget(
        glob.targetRaw,
        location.file,
        allFilePaths,
        config,
        { parsedFiles: context.parsedFiles, parsedImport: glob },
        visited,
      ) === null;
    return globsSupply(published, follow, opaque) ? [location.file] : null;
  }
  // Inline `mod` globs stay out of that closure, and a restricted glob's
  // receipt must be weighed against the published ones: rustc rejects a name
  // two globs supply as different items (E0659), so two different hits refuse.
  for (const [key, files] of follow(published)) hits.set(key, files);
  const [hit, ...others] = hits.values();
  return hit === undefined || others.length > 0 ? null : hit;
}

/** The restricted globs of `file`'s `module` whose visibility reaches `importer`. */
function visibleRestrictedGlobs(
  file: string,
  module: string,
  importer: string,
  allFilePaths: ReadonlySet<string>,
  resolutionConfig: unknown,
  context: ImportResolutionContext,
): readonly ParsedImport[] {
  const workspace = { parsedFiles: context.parsedFiles, allFilePaths, resolutionConfig };
  return (workspaceFor(context).restrictedGlobsByFile.get(file)?.get(module) ?? []).filter((glob) =>
    rustRestrictionAdmits(glob.restrictedVisibility, file, importer, workspace),
  );
}

/**
 * A restricted glob republishes into its module only where it is visible, which
 * the shared re-export closure, one per file, cannot express. So for an
 * importer there, a glob of the module also expands the restricted globs'
 * targets (`use crate::barrel::*` reaches barrel's `pub(crate) use
 * crate::source::*`), and a named import its module answers through such a
 * glob alone follows it. Without the layout's crate, `globNamedTarget` does
 * this for Cargo workspaces.
 */
function withRestrictedGlobs(
  target: string | readonly string[] | null,
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  config: unknown,
  context: ImportResolutionContext,
  visited: ReadonlySet<ParsedImport>,
): string | readonly string[] | null {
  const imported = context.parsedImport;
  if (target === null || imported === undefined) return target;
  const globsOf = (file: string): readonly ParsedImport[] =>
    visibleRestrictedGlobs(file, '', fromFile, allFilePaths, config, context).filter(
      (glob) => !visited.has(glob),
    );
  const workspace = workspaceFor(context);
  if (imported.kind === 'wildcard') {
    const files = typeof target === 'string' ? [target] : [...target];
    // `for…of` also visits the targets appended while it runs.
    for (const file of files) {
      const own = moduleItemNames(file, workspace);
      for (const glob of globsOf(file)) {
        const next = resolveRustImportTargetOnce(
          glob.targetRaw,
          file,
          allFilePaths,
          config,
          { parsedFiles: context.parsedFiles, parsedImport: glob },
          visited,
        );
        for (const reached of next === null ? [] : typeof next === 'string' ? [next] : next) {
          // The module's own item shadows its glob's name, which a whole-file
          // target cannot leave out: such a target stays out altogether.
          const shadowed = [...moduleItemNames(reached, workspace)].some((name) => own.has(name));
          if (!shadowed && !files.includes(reached)) files.push(reached);
        }
      }
    }
    return files.length === (typeof target === 'string' ? 1 : target.length) ? target : files;
  }
  if (typeof target !== 'string' || !('importedName' in imported)) return target;
  const name = imported.importedName;
  const declares = (file: string): boolean =>
    moduleItemNames(file, workspace).has(name) ||
    workspace.reexportsByFile
      .get(file)
      ?.get(name)
      ?.some((reexport) => reexport.module === '') === true;
  if (declares(target) || workspace.reexportsByFile.get(target)?.has(name)) return target;
  const hits = followGlobs(globsOf(target), name, target, allFilePaths, config, context, visited);
  const [hit, ...others] = hits.values();
  // Without Cargo a path's module file stands in for an item it may not
  // declare: follow a glob only to a file that does.
  return hit === undefined || others.length > 0 || !hit.some(declares) ? target : hit;
}

/** The names `file`'s module declares itself. */
function moduleItemNames(file: string, workspace: ImportWorkspace): ReadonlySet<string> {
  const names = new Set<string>();
  for (const [name, defs] of workspace.definitionsByFile.get(file) ?? []) {
    if (defs.some((def) => workspace.fileModuleItems.has(def.nodeId))) names.add(name);
  }
  return names;
}

/**
 * Can one of `globs` supply a name: following them reaches it, or one names a
 * module outside the workspace, whose items are unknown.
 */
function globsSupply(
  globs: readonly ParsedImport[],
  follow: (globs: readonly ParsedImport[]) => ReadonlyMap<string, readonly string[]>,
  opaque: (glob: ParsedImport) => boolean,
): boolean {
  return globs.length > 0 && (follow(globs).size > 0 || globs.some(opaque));
}

/** The files each glob's receipt for `name` resolves to, one entry per distinct result. */
function followGlobs(
  globs: readonly ParsedImport[],
  name: string,
  file: string,
  allFilePaths: ReadonlySet<string>,
  config: unknown,
  context: ImportResolutionContext,
  visited: ReadonlySet<ParsedImport>,
): Map<string, readonly string[]> {
  const hits = new Map<string, readonly string[]>();
  for (const glob of globs) {
    // Glob cycles are legal Rust; a glob already on this chain adds nothing.
    if (visited.has(glob)) continue;
    const via: ParsedImport = {
      kind: 'named',
      localName: name,
      importedName: name,
      targetRaw: `${glob.targetRaw}::${name}`,
      ...(glob.declaredAtScope === undefined ? {} : { declaredAtScope: glob.declaredAtScope }),
    };
    const target = resolveRustImportTarget(
      via.targetRaw,
      file,
      allFilePaths,
      config,
      { parsedFiles: context.parsedFiles, parsedImport: via },
      new Set([...visited, glob]),
    );
    if (target === null) continue;
    const files =
      typeof target === 'string' ? [target] : [...target].sort((a, b) => a.localeCompare(b));
    hits.set(files.join('\n'), files);
  }
  return hits;
}

/**
 * A glob `use m::*` names a module, so it resolves over Cargo's module tree as
 * a whole path — the legacy file walk reads `super`/`self` from the file's
 * directory, which is one level off for any file that is not `mod.rs`.
 *
 * Finalize expands a glob over a whole file's module scope, so only a file
 * module is a usable target. An inline `mod` target resolves to no file rather
 * than to its host file, whose top-level items the glob does not import.
 */
function cargoGlobTarget(
  segments: readonly string[],
  targetRaw: string,
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  config: unknown,
  context: ImportResolutionContext,
): { readonly target: string | readonly string[] | null } | undefined {
  const imported = context.parsedImport;
  if (imported?.kind !== 'wildcard') return undefined;
  if (rustUsesRelativeImportPaths(config, fromFile) === undefined) return undefined;
  const workspace = workspaceFor(context);
  const parsed = workspace.files.get(fromFile);
  if (parsed === undefined) return undefined;
  const modules = rustCargoImportedModules(
    config,
    fromFile,
    segments,
    workspace.moduleOf(imported.declaredAtScope ?? parsed.moduleScope),
    targetRaw.startsWith('::'),
  );
  if (modules === undefined) return undefined;
  const files = [
    ...new Set(
      modules
        .filter((location) => location.module === '' && allFilePaths.has(location.file))
        .map((location) => location.file),
    ),
  ];
  return { target: files.length > 1 ? files : (files[0] ?? null) };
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

/**
 * The same whole-module glob target as {@link cargoGlobTarget}, for a crate
 * without Cargo metadata, read off Rust's file layout. A `self`/`super`/`crate`
 * path is walked exactly: `super` first leaves the inline `mod` blocks the glob
 * sits in, then steps to the parent file module (`a/b.rs` and `a/b/mod.rs` are
 * both children of `a`). The legacy walk took `super` from the file's directory
 * and fell back to a path prefix for unknown tails — fine for an item import,
 * where a prefix file may declare the item, but a glob names a module, so a
 * prefix is a different module. Other path heads keep the legacy resolution.
 */
function fileLayoutGlobTarget(
  segments: readonly string[],
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  context: ImportResolutionContext,
): { readonly target: string | null } | undefined {
  const head = segments[0];
  if (context.parsedImport?.kind !== 'wildcard' || !LAYOUT_PATH_HEADS.includes(head ?? '')) {
    return undefined;
  }
  const location = layoutGlobLocation(segments, fromFile, allFilePaths, context);
  return location === undefined
    ? undefined
    : { target: location?.module === '' ? location.file : null };
}

const LAYOUT_PATH_HEADS: readonly string[] = ['self', 'super', 'crate'];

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
  const start: LayoutModule =
    head !== 'crate'
      ? layoutModuleOf(from, workspace, allFilePaths)
      : outsideSrc !== null
        ? layoutModuleOf(outsideSrc, workspace, allFilePaths)
        : { file: firstExisting(crateRoot, allFilePaths), dir: srcRoot };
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
  let rest = path;
  for (; rest[0] === 'super'; rest = rest.slice(1)) {
    if (blocks.pop() !== undefined) continue;
    at = layoutParent(at, workspace, files);
    // `super` above a crate root does not exist.
    if (at === null) return null;
    if (at.file === null) {
      const owner = inlineOwner(at.dir, workspace, files);
      if (owner === null) return null;
      at = owner.at;
      blocks.push(...owner.blocks);
    }
  }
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
  const path = module.join('::');
  const isModuleItem = (scope: Scope): boolean => {
    const parent = scope.parent === null ? undefined : workspace.scopes.get(scope.parent);
    return parent?.kind === 'Module' || (parent?.kind === 'Namespace' && isModuleItem(parent));
  };
  return workspace.files
    .get(file)
    ?.scopes.find(
      (scope) =>
        scope.kind === 'Namespace' && workspace.moduleOf(scope.id) === path && isModuleItem(scope),
    );
}

/**
 * The inline `mod` a private or restricted glob names when it names no file
 * module: `use inner::*`, `use self::inner::*`, `use super::*` from a file
 * below `mod inner { … }`. Recorded for {@link rustWildcardItems}, which binds
 * that module's own items. A `pub use` glob of one stays unresolved: the
 * shared re-export closure is per file and would republish the whole file.
 */
function inlineGlobTarget(
  targetRaw: string,
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  config: unknown,
  context: ImportResolutionContext,
): InlineGlob | undefined {
  const imported = context.parsedImport;
  if (imported?.kind !== 'wildcard' || imported.reexportsName !== false) return undefined;
  const workspace = workspaceFor(context);
  const parsed = workspace.files.get(fromFile);
  if (parsed === undefined) return undefined;
  const segments = targetRaw.split('::').filter(Boolean);
  let locations: readonly { readonly file: string; readonly module: string }[] | undefined;
  if (rustUsesRelativeImportPaths(config, fromFile) === undefined) {
    // A bare path names a module of the glob's own first, as the 2018 layout does.
    const path = LAYOUT_PATH_HEADS.includes(segments[0] ?? '') ? segments : ['self', ...segments];
    const location = layoutGlobLocation(path, fromFile, allFilePaths, context);
    locations = location ? [location] : undefined;
  } else {
    locations = rustCargoImportedModules(
      config,
      fromFile,
      segments,
      workspace.moduleOf(imported.declaredAtScope ?? parsed.moduleScope),
      targetRaw.startsWith('::'),
    );
  }
  const [location, ...others] = (locations ?? []).filter(
    (candidate) => candidate.module !== '' && allFilePaths.has(candidate.file),
  );
  if (location === undefined || others.length > 0) return undefined;
  const scope = inlineModuleScope(workspace, location.file, location.module.split('::'));
  if (scope === undefined) return undefined;
  const inline = { file: location.file, scope };
  workspace.inlineGlobs.set(imported, inline);
  return inline;
}

/** A declared module is evidence; a similarly named file elsewhere is not. */
function declaredRelativeTarget(
  segments: readonly string[],
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  resolutionConfig: unknown,
  context: ImportResolutionContext,
): { readonly target: string | readonly string[] | null } | undefined {
  const workspace = workspaceFor(context);
  const parsed = workspace.files.get(fromFile);
  if (parsed === undefined) return undefined;
  let scope = workspace.scopes.get(context.parsedImport?.declaredAtScope ?? parsed.moduleScope);
  const visited = new Set<string>();
  while (scope !== undefined && !visited.has(scope.id)) {
    visited.add(scope.id);
    const ownNamespace =
      scope.kind === 'Namespace'
        ? scope.ownedDefs.find((def) => def.type === 'Namespace')?.nodeId
        : undefined;
    const declarations = new Set(
      (scope.bindings.get(segments[0]) ?? [])
        .filter(
          (binding) =>
            binding.origin === 'local' &&
            binding.def.type === 'Namespace' &&
            binding.def.nodeId !== ownNamespace,
        )
        .map((binding) => binding.def.nodeId),
    );
    if (declarations.size > 0) {
      if (declarations.size !== 1) return { target: null };
      const inline: string[] = [];
      let owner: Scope | undefined = scope;
      while (owner !== undefined) {
        if (owner.kind === 'Namespace') {
          const name = owner.ownedDefs
            .find((def) => def.type === 'Namespace')
            ?.qualifiedName?.split('.')
            .pop();
          if (name !== undefined) inline.unshift(name);
        }
        owner = owner.parent === null ? undefined : workspace.scopes.get(owner.parent);
      }
      const normalized = fromFile.replace(/\\/g, '/');
      const slash = normalized.lastIndexOf('/');
      const directory = slash === -1 ? '' : normalized.slice(0, slash);
      const filename = normalized.slice(slash + 1);
      const ownsDirectory =
        ['lib.rs', 'main.rs', 'mod.rs'].includes(filename) ||
        rustIsExclusiveCargoRoot(resolutionConfig, fromFile);
      const base = ownsDirectory ? directory : normalized.replace(/\.rs$/, '');
      const modulePath = [...inline, ...segments];
      const target = resolveModulePath(modulePath, base, allFilePaths);
      if (ownsDirectory || rustUsesRelativeImportPaths(resolutionConfig, fromFile) !== undefined) {
        return { target };
      }
      // A standalone source may be passed directly to rustc as a custom crate
      // root. Without Cargo membership, both its module layout and that root
      // layout are possible; keep ambiguity when both contain the module.
      const rootTarget = resolveModulePath(modulePath, directory, allFilePaths);
      const candidates = [
        ...new Set(
          [target, rootTarget].flatMap((candidate) =>
            candidate === null ? [] : typeof candidate === 'string' ? [candidate] : candidate,
          ),
        ),
      ];
      return {
        target:
          candidates.length === 0 ? null : candidates.length === 1 ? candidates[0] : candidates,
      };
    }
    scope = scope.parent === null ? undefined : workspace.scopes.get(scope.parent);
  }
  return undefined;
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
  visited: ReadonlySet<ParsedImport> = new Set(),
): string | readonly string[] | null {
  const target = resolveRustImportTargetOnce(
    targetRaw,
    fromFile,
    allFilePaths,
    resolutionConfig,
    context,
    visited,
  );
  if (context === undefined) return target;
  const inline =
    target === null
      ? inlineGlobTarget(targetRaw, fromFile, allFilePaths, resolutionConfig, context)
      : undefined;
  return (
    inline?.file ??
    withRestrictedGlobs(target, fromFile, allFilePaths, resolutionConfig, context, visited)
  );
}

function resolveRustImportTargetOnce(
  targetRaw: string,
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  resolutionConfig?: unknown,
  context?: ImportResolutionContext,
  visited: ReadonlySet<ParsedImport> = new Set(),
): string | readonly string[] | null {
  if (!targetRaw) return null;

  const segments = targetRaw.split('::').filter(Boolean);
  if (segments.length === 0) return null;

  if (context !== undefined) {
    // Inline re-export chains are a provider-only supplement to the shared
    // SCC closure. Cycles and excessive depth conservatively stay unresolved.
    const imported = context.parsedImport;
    if (imported !== undefined && (visited.has(imported) || visited.size >= 64)) return null;
    const nextVisited = imported === undefined ? visited : new Set([...visited, imported]);
    const exact =
      cargoNamedTarget(
        segments,
        targetRaw,
        fromFile,
        allFilePaths,
        resolutionConfig,
        context,
        nextVisited,
      ) ??
      cargoGlobTarget(segments, targetRaw, fromFile, allFilePaths, resolutionConfig, context) ??
      fileLayoutGlobTarget(segments, fromFile, allFilePaths, context);
    if (exact !== undefined) return exact.target;
  }

  const fromNormalized = fromFile.replace(/\\/g, '/');
  const fromDir = fromNormalized.includes('/')
    ? fromNormalized.slice(0, fromNormalized.lastIndexOf('/'))
    : '';

  if (segments[0] === 'crate') {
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
          : exportedMacrosOf(root, name, workspaceFor(context), allFilePaths);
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

  if (segments[0] === 'super' || segments[0] === 'self') {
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
    workspaceResult ?? resolveModulePath(segments, findSrcRoot(fromNormalized), allFilePaths);
  if (relative === undefined) return legacyTarget;
  // A file shared by 2015 and modern targets has both interpretations. Keep
  // every possible target instead of selecting an edition by visitation order.
  const candidates = [
    ...new Set(
      [relative.target, legacyTarget].flatMap((target) =>
        target === null ? [] : typeof target === 'string' ? [target] : target,
      ),
    ),
  ];
  return candidates.length === 0 ? null : candidates.length === 1 ? candidates[0] : candidates;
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
): string | readonly string[] | null {
  if (pathSegments.length === 0) {
    const modPath = baseDir ? `${baseDir}/mod.rs` : 'mod.rs';
    if (allFilePaths.has(modPath)) return modPath;
    return null;
  }

  const modulePath = pathSegments.join('/');

  // Try direct file
  const directFile = baseDir ? `${baseDir}/${modulePath}.rs` : `${modulePath}.rs`;
  if (allFilePaths.has(directFile)) return directFile;

  // Try mod.rs inside directory
  const modFile = baseDir ? `${baseDir}/${modulePath}/mod.rs` : `${modulePath}/mod.rs`;
  if (allFilePaths.has(modFile)) return modFile;

  // Try partial path resolution: for `use crate::models::User` where
  // User is a type inside models.rs, resolve to `src/models.rs`
  if (pathSegments.length >= 2) {
    const parentPath = pathSegments.slice(0, -1).join('/');
    const parentFile = baseDir ? `${baseDir}/${parentPath}.rs` : `${parentPath}.rs`;
    if (allFilePaths.has(parentFile)) return parentFile;

    const parentModFile = baseDir ? `${baseDir}/${parentPath}/mod.rs` : `${parentPath}/mod.rs`;
    if (allFilePaths.has(parentModFile)) return parentModFile;
  }

  // Fallback: try increasingly shorter path prefixes
  for (let i = pathSegments.length - 2; i >= 1; i--) {
    const prefix = pathSegments.slice(0, i).join('/');
    const prefixFile = baseDir ? `${baseDir}/${prefix}.rs` : `${prefix}.rs`;
    if (allFilePaths.has(prefixFile)) return prefixFile;
    const prefixModFile = baseDir ? `${baseDir}/${prefix}/mod.rs` : `${prefix}/mod.rs`;
    if (allFilePaths.has(prefixModFile)) return prefixModFile;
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
