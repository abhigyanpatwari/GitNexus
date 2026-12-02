import type { ParsedFile, ParsedImport, Scope, SymbolDefinition } from 'gitnexus-shared';
import type { ImportResolutionContext } from '../../scope-resolution/contract/scope-resolver.js';
import {
  rustCargoImportedModules,
  rustFilesShareCargoTarget,
  rustIsExclusiveCargoRoot,
  rustUsesRelativeImportPaths,
} from './cargo-targets.js';
import { rustVisibilityAdmits } from './simple-hooks.js';
import { canonicalRustIdent } from './visibility.js';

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
    const scope = scopes.get(scopeId);
    if (scope === undefined) return '';
    if (scope.parent === null && scope.kind !== 'Namespace') return '';
    const cached = moduleByScope.get(scopeId);
    if (cached !== undefined) return cached;
    const parent = scope.parent === null ? '' : moduleAt(scope.parent);
    const ownRaw =
      scope.kind === 'Namespace'
        ? scope.ownedDefs
            .find((def) => def.type === 'Namespace')
            ?.qualifiedName?.split('.')
            .pop()
        : undefined;
    const own = ownRaw === undefined ? undefined : canonicalRustIdent(ownRaw);
    const module = [parent, own].filter(Boolean).join('::');
    if (module !== '') moduleByScope.set(scopeId, module);
    return module;
  };
  for (const file of context.parsedFiles) {
    let byName: Map<string, SymbolDefinition[]> | undefined;
    let reexports: Map<string, ScopedReexport[]> | undefined;
    for (const def of file.localDefs) {
      const name = def.qualifiedName?.split('.').pop();
      if (!name) continue;
      if (byName === undefined) definitionsByFile.set(file.filePath, (byName = new Map()));
      let entries = byName.get(name);
      if (entries === undefined) byName.set(name, (entries = []));
      entries.push(def);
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
    let globs: Map<string, ParsedImport[]> | undefined;
    let restrictedGlobs: Map<string, ParsedImport[]> | undefined;
    for (const imp of file.parsedImports) {
      if (imp.kind === 'wildcard') {
        const scope = imp.declaredAtScope ?? file.moduleScope;
        const owner = scopes.get(scope);
        if (owner?.kind !== 'Module' && owner?.kind !== 'Namespace') continue;
        let byModule: Map<string, ParsedImport[]>;
        if (imp.reexportsName === false) {
          byModule =
            restrictedGlobs ??
            (restrictedGlobsByFile.set(file.filePath, (restrictedGlobs = new Map())),
            restrictedGlobs);
        } else {
          byModule = globs ?? (globReexportsByFile.set(file.filePath, (globs = new Map())), globs);
        }
        const module = moduleAt(scope);
        let entries = byModule.get(module);
        if (entries === undefined) byModule.set(module, (entries = []));
        entries.push(imp);
        continue;
      }
      if (!('localName' in imp)) continue;
      const scope = imp.declaredAtScope ?? file.moduleScope;
      let names = importsByScope.get(scope);
      if (names === undefined) importsByScope.set(scope, (names = new Map()));
      let entries = names.get(imp.localName);
      if (entries === undefined) names.set(imp.localName, (entries = []));
      entries.push(imp);
      const owner = scopes.get(scope);
      if (imp.kind === 'reexport' && (owner?.kind === 'Module' || owner?.kind === 'Namespace')) {
        if (reexports === undefined) reexportsByFile.set(file.filePath, (reexports = new Map()));
        let modules = reexports.get(imp.localName);
        if (modules === undefined) reexports.set(imp.localName, (modules = []));
        modules.push({ module: moduleAt(scope), imported: imp });
      }
    }
  }
  workspace = {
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
  };
  importWorkspace.set(context.parsedFiles, workspace);
  return workspace;
}

/**
 * Names a glob `use m::*` brings in from the file whose module scope is
 * `targetModuleScope`, out of the shared finalizer's candidates (the file's
 * defs plus its re-export closure).
 *
 * A file's defs of a name also hold impl methods and items of inline `mod`
 * blocks, neither nameable through `m::*`. So a name passes when the file's
 * module declares it itself, and then binds those items alone
 * (`rustModuleItemsNamed`); or when the file has no def of it, in which case
 * it can only have come from the file's own `pub use` re-exports.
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
  const rootGlobs = workspace.globReexportsByFile.get(file.filePath)?.get('') ?? [];
  const allFilePaths = rootGlobs.length > 0 ? new Set(workspace.files.keys()) : undefined;
  return availableNames.filter((name) => {
    const defs = definitions?.get(name);
    if (defs === undefined || defs.some((def) => workspace.fileModuleItems.has(def.nodeId))) {
      return true;
    }
    if (reexports?.get(name)?.some((r) => r.module === '') === true) {
      return true;
    }
    if (allFilePaths !== undefined) {
      const hits = followGlobs(
        rootGlobs,
        name,
        file.filePath,
        allFilePaths,
        undefined,
        { parsedFiles },
        new Set(),
      );
      if (hits.size > 0) return true;
    }
    return false;
  });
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
  return defs.filter((def) => workspace.fileModuleItems.has(def.nodeId));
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
      if (definitions.some((def) => def.type === 'Namespace')) {
        const subModules = rustCargoImportedModules(
          config,
          fromFile,
          segments,
          owner.join('::'),
          targetRaw.startsWith('::'),
        );
        for (const sub of subModules ?? []) {
          if (sub.module === '' && allFilePaths.has(sub.file)) candidates.add(sub.file);
        }
      }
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
 * When a layout-mode named import resolves to a module file that has no
 * root-level definition or named re-export for the requested item, follow
 * globs declared in that module (such as `pub(crate) use inner::*;`) so
 * same-crate callers can reach the re-exported file without Cargo metadata.
 */
function followLayoutModuleGlobs(
  resolved: string | readonly string[] | null,
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  resolutionConfig: unknown,
  context: ImportResolutionContext | undefined,
  visited: ReadonlySet<ParsedImport>,
): string | readonly string[] | null {
  if (typeof resolved !== 'string' || context === undefined) return resolved;
  const imported = context.parsedImport;
  if (
    imported === undefined ||
    (imported.kind !== 'named' && imported.kind !== 'alias' && imported.kind !== 'reexport')
  ) {
    return resolved;
  }
  const workspace = workspaceFor(context);
  const defs = workspace.definitionsByFile.get(resolved)?.get(imported.importedName) ?? [];
  if (defs.some((def) => workspace.moduleDefinitions.has(def.nodeId))) return resolved;
  const reexports = workspace.reexportsByFile.get(resolved)?.get(imported.importedName) ?? [];
  if (reexports.some((reexport) => reexport.module === '')) return resolved;
  const hasRootGlobs =
    (workspace.globReexportsByFile.get(resolved)?.get('')?.length ?? 0) > 0 ||
    (workspace.restrictedGlobsByFile.get(resolved)?.get('')?.length ?? 0) > 0;
  if (!hasRootGlobs) return resolved;
  const files = globNamedTarget(
    { file: resolved, module: '' },
    imported.importedName,
    fromFile,
    allFilePaths,
    resolutionConfig,
    context,
    visited,
  );
  if (files === null || files.length === 0) return null;
  return files.length === 1 ? files[0]! : files;
}

/**
 * Files `name` reaches through the globs written in `location`'s module, for
 * a named import that found no def or named re-export there; `null` refuses.
 *
 * A `pub use …::*` republishes to every importer. A `pub(crate)`, `pub(super)`
 * or private glob republishes only inside its crate: rustc accepts
 * `crate::m::name` only where that glob is visible, so valid code names it only
 * from there, and a same-crate importer may follow it. Glob importers do not:
 * `use crate::m::*` sees a restricted glob's names only where it is visible,
 * which a per-file export surface cannot express.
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
  const admitsGlob = (glob: ParsedImport): boolean => {
    const vis = glob.kind === 'wildcard' ? glob.restrictedVisibility : undefined;
    if (vis === undefined) return true;
    return rustVisibilityAdmits(
      {
        nodeId: '',
        nameRange: { startLine: 0, startCol: 0, endLine: 0, endCol: 0 },
        declarationRange: { startLine: 0, startCol: 0, endLine: 0, endCol: 0 },
        filePath: location.file,
        type: 'Function',
        restrictedVisibility: vis,
      },
      fromFile,
      context.parsedImport?.declaredAtScope,
      context.parsedFiles,
      config,
    );
  };
  const published = (
    workspace.globReexportsByFile.get(location.file)?.get(location.module) ?? []
  ).filter(admitsGlob);
  const restricted = (
    workspace.restrictedGlobsByFile.get(location.file)?.get(location.module) ?? []
  ).filter(admitsGlob);
  const hits = follow(restricted);
  // File-level `pub use …::*` (and same-crate `pub(crate) use …::*`) are
  // edges of the shared re-export closure, which follows chains and cycles and
  // refuses glob-vs-glob collisions. The module is the target only if one of
  // them can supply `name`.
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
 * Whether the file layout makes `file` a crate root. `lib.rs` and `main.rs`
 * are roots unless the parent module file declares them: `lib` and `main` are
 * ordinary module names, so `src/a/lib.rs` is the module `a::lib` when
 * `src/a.rs` or `src/a/mod.rs` says `mod lib;`. Without Cargo metadata a
 * `#[path]` module is not visible here; the Cargo-aware walk models it.
 */
function isLayoutCrateRoot(file: string, workspace: ImportWorkspace, files: ReadonlySet<string>) {
  const slash = file.lastIndexOf('/');
  const name = file.slice(slash + 1);
  if (name !== 'lib.rs' && name !== 'main.rs' && name !== 'build.rs') return false;
  if (slash === -1) return true;
  const dir = file.slice(0, slash);
  const parent = firstExisting([joinPath(dir, 'mod.rs'), `${dir}.rs`], files);
  const moduleScope = parent === null ? undefined : workspace.files.get(parent)?.moduleScope;
  const declared = (
    workspace.scopes.get(moduleScope ?? '')?.bindings.get(name.slice(0, -3)) ?? []
  ).some((binding) => binding.origin === 'local' && binding.def.type === 'Namespace');
  return !declared;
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
  const roots = [joinPath(dir, 'lib.rs'), joinPath(dir, 'main.rs')].filter((root) =>
    isLayoutCrateRoot(root, workspace, files),
  );
  const candidates = [joinPath(dir, 'mod.rs'), ...roots, ...(dir === '' ? [] : [`${dir}.rs`])];
  return { file: firstExisting(candidates, files), dir };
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
  const imported = context.parsedImport;
  const head = segments[0];
  if (imported?.kind !== 'wildcard' || (head !== 'self' && head !== 'super' && head !== 'crate')) {
    return undefined;
  }
  const workspace = workspaceFor(context);
  const parsed = workspace.files.get(fromFile);
  if (parsed === undefined) return undefined;
  const from = fromFile.replaceAll('\\', '/');
  const srcRoot = findSrcRoot(from);
  const crateRoot = [joinPath(srcRoot, 'lib.rs'), joinPath(srcRoot, 'main.rs')];
  const start: LayoutModule =
    head === 'crate'
      ? { file: firstExisting(crateRoot, allFilePaths), dir: srcRoot }
      : { file: from, dir: childModuleDir(from, isLayoutCrateRoot(from, workspace, allFilePaths)) };
  const inline =
    head === 'crate' ? '' : workspace.moduleOf(imported.declaredAtScope ?? parsed.moduleScope);
  const path = head === 'super' ? segments : segments.slice(1);
  return { target: walkLayout(start, path, inline, workspace, allFilePaths) };
}

/**
 * The file module `path` names from `start`, whose glob sits in the inline
 * `mod` blocks `inline` (`a::b`): `super` first leaves those blocks, then
 * steps up file modules. `null` where no file module answers.
 */
function walkLayout(
  start: LayoutModule,
  path: readonly string[],
  inline: string,
  workspace: ImportWorkspace,
  files: ReadonlySet<string>,
): string | null {
  const blocks = inline.split('::').filter(Boolean);
  let at: LayoutModule | null = start;
  let rest = path;
  for (; rest[0] === 'super'; rest = rest.slice(1)) {
    if (blocks.pop() !== undefined) continue;
    at = layoutParent(at, workspace, files);
    // `super` above a crate root does not exist.
    if (at === null) return null;
  }
  for (const segment of rest) {
    // Below an inline `mod` the target is inline too: no file scope to expand.
    if (blocks.length > 0 || at.file === null) return null;
    const dir = joinPath(at.dir, segment);
    at = { file: firstExisting([`${dir}.rs`, joinPath(dir, 'mod.rs')], files), dir };
  }
  return blocks.length > 0 ? null : at.file;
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
    // declares or re-exports (`pub use a::X;` in lib.rs) — #821.
    const resolved =
      target === null && cratePath.length === 1
        ? root
        : (moduleHomonymTargets(
            target,
            cratePath.length === 1
              ? root
              : resolveModulePath(cratePath.slice(0, -1), srcRoot, allFilePaths),
            cratePath.at(-1),
            context,
          ) ?? target);
    return followLayoutModuleGlobs(resolved, fromFile, allFilePaths, resolutionConfig, context, visited);
  }

  if (segments[0] === 'super' || segments[0] === 'self') {
    const restPath = segments.slice(1);
    let baseDir = fromDir;
    let directParent: string | null = null;
    if (context !== undefined) {
      const workspace = workspaceFor(context);
      const parsed = workspace.files.get(fromNormalized);
      const selfLayout: LayoutModule = {
        file: fromNormalized,
        dir: childModuleDir(
          fromNormalized,
          isLayoutCrateRoot(fromNormalized, workspace, allFilePaths),
        ),
      };
      if (segments[0] === 'self') {
        baseDir = selfLayout.dir;
        directParent = fromNormalized;
      } else {
        const inline = workspace.moduleOf(
          context.parsedImport?.declaredAtScope ?? parsed?.moduleScope ?? '',
        );
        if (inline !== '') {
          baseDir = selfLayout.dir;
          directParent = fromNormalized;
        } else {
          const parentLayout = layoutParent(selfLayout, workspace, allFilePaths);
          baseDir =
            parentLayout?.dir ??
            (fromDir.includes('/') ? fromDir.slice(0, fromDir.lastIndexOf('/')) : '');
          directParent = parentLayout?.file ?? null;
        }
      }
    } else if (segments[0] === 'super') {
      baseDir = fromDir.includes('/') ? fromDir.slice(0, fromDir.lastIndexOf('/')) : '';
    }
    const target = resolveModulePath(restPath, baseDir, allFilePaths);
    const parent =
      restPath.length > 1
        ? resolveModulePath(restPath.slice(0, -1), baseDir, allFilePaths)
        : directParent;
    const resolved =
      target === null && restPath.length === 1
        ? parent
        : (moduleHomonymTargets(target, parent, restPath.at(-1), context) ?? target);
    return followLayoutModuleGlobs(resolved, fromFile, allFilePaths, resolutionConfig, context, visited);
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
