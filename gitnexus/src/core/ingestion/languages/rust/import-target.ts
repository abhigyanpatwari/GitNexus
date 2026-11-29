import { indexTopLevelExportsByName } from 'gitnexus-shared';
import type { ParsedFile, ParsedImport, Scope, SymbolDefinition } from 'gitnexus-shared';
import type { ImportResolutionContext } from '../../scope-resolution/contract/scope-resolver.js';
import {
  rustCargoImportedModules,
  rustFilesKnownToShareTarget,
  rustIsExclusiveCargoRoot,
  rustUsesRelativeImportPaths,
} from './cargo-targets.js';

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
  /** Module and inline `mod` scopes by `JSON.stringify([file, module])`. */
  readonly moduleScopes: ReadonlyMap<string, string>;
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
  const moduleScopes = new Map<string, string>();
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
      moduleScopes.set(JSON.stringify([file.filePath, moduleAt(scope.id)]), scope.id);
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
    moduleScopes,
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
  return availableNames.filter((name) => {
    const defs = definitions?.get(name);
    return defs === undefined || defs.some((def) => workspace.fileModuleItems.has(def.nodeId));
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
    const isHere = (def: SymbolDefinition): boolean =>
      workspace.moduleDefinitions.has(def.nodeId) &&
      (def.namespacePrefix ?? '').replaceAll('.', '::') === location.module;
    // The shared finalizer matches a file-wide simple name among module-level
    // declarations (Rust binds named imports top-level only: a `use` never
    // reaches an impl member), preferring a callable or type over a value. A
    // precise module receipt must not let it bind a different namespace or a
    // same-file homonym, so the file answers only when the def it would bind
    // is this module's item. A fn-local `let` of the name never outranks it;
    // `#[cfg]` alternatives of the item are the same item to a caller.
    const targetFile = workspace.files.get(location.file);
    const own =
      targetFile === undefined
        ? definitions[0]
        : indexTopLevelExportsByName(targetFile.localDefs).get(imported.importedName);
    if (definitions.length > 1 && own !== undefined && !isHere(own) && definitions.some(isHere))
      return { target: null };
    const ownHere = own !== undefined && isHere(own);
    const reexports =
      workspace.reexportsByFile.get(location.file)?.get(imported.importedName) ?? [];
    // Identical `pub use` lines are one re-export; a relative path means
    // something different in each module, an absolute one does not.
    const sourceOf = (reexport: ScopedReexport, inFile: boolean): string =>
      JSON.stringify([
        inFile && /^(crate|\$crate)?::/.test(reexport.imported.targetRaw) ? '' : reexport.module,
        reexport.imported.targetRaw,
        reexport.imported.importedName,
      ]);
    const here = [
      ...new Map(
        reexports
          .filter((reexport) => reexport.module === location.module)
          .map((reexport) => [sourceOf(reexport, false), reexport]),
      ).values(),
    ];
    // A `use` of any visibility forwards its name to the importers that may
    // name it, and rustc accepts `crate::m::name` only where that `use` is
    // visible; outside the crate only `pub use` is. So a same-crate importer
    // may also follow a `pub(crate)`, `pub(super)` or private `use` here, as
    // long as it keeps the spelling.
    const scope = workspace.moduleScopes.get(JSON.stringify([location.file, location.module]));
    const inCrateUses =
      here.length > 0 ||
      scope === undefined ||
      !rustFilesKnownToShareTarget(config, fromFile, location.file)
        ? []
        : [
            ...new Map(
              (workspace.importsByScope.get(scope)?.get(imported.importedName) ?? [])
                .filter(
                  (use): use is Extract<ParsedImport, { kind: 'named' }> =>
                    use !== imported &&
                    use.kind === 'named' &&
                    use.importedName === imported.importedName,
                )
                .map((use) => [use.targetRaw, use]),
            ).values(),
          ];
    // `mod foo; pub use foo::foo;` binds a module AND a value under one name;
    // a call names the value, which only the re-export carries.
    if (ownHere && !(own.type === 'Namespace' && here.length + inCrateUses.length > 0)) {
      candidates.add(location.file);
      // `use crate::ir;` binds the `mod ir;` declaration here, but the module's
      // items live in its own file: import evidence (which `ir::DataSlice` is
      // meant) must reach that file, not only the file declaring the module.
      // Only as evidence: importing module `foo` never imports `foo::foo`, so
      // the file is added only when it holds nothing the name could bind.
      if (own.type === 'Namespace') {
        for (const module of rustCargoImportedModules(
          config,
          fromFile,
          segments,
          owner.join('::'),
          targetRaw.startsWith('::'),
        ) ?? []) {
          if (
            module.module === '' &&
            allFilePaths.has(module.file) &&
            !workspace.definitionsByFile.get(module.file)?.has(imported.importedName) &&
            !workspace.reexportsByFile.get(module.file)?.has(imported.importedName) &&
            ![...(workspace.globReexportsByFile.get(module.file)?.get('') ?? [])].some((glob) => {
              // A file-level `pub use x::*` could republish the name from x.
              const target = resolveRustImportTarget(
                glob.targetRaw ?? '',
                module.file,
                allFilePaths,
                config,
                { parsedFiles: context.parsedFiles, parsedImport: glob },
                visited,
              );
              return targetFiles(target).some((file) =>
                workspace.definitionsByFile.get(file)?.has(imported.importedName),
              );
            })
          )
            candidates.add(module.file);
        }
      }
      continue;
    }
    if (inCrateUses.length > 0) {
      const [use, ...competing] = inCrateUses;
      if (use === undefined || competing.length > 0) return { target: null };
      const target = resolveRustImportTarget(
        use.targetRaw,
        location.file,
        allFilePaths,
        config,
        { parsedFiles: context.parsedFiles, parsedImport: use },
        visited,
      );
      if (target === null) return { target: null };
      for (const file of typeof target === 'string' ? [target] : target) candidates.add(file);
      continue;
    }
    if (here.length === 0) {
      // A homonym elsewhere in the file (fn-local, inline `mod`) is not this
      // module's name, and nothing republishes it here.
      if (own !== undefined || reexports.length > 0) continue;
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
    // Several different re-exports of one name in one module name different
    // namespaces (rustc rejects two in one, E0252), which the shared closure
    // and the receipts below keep apart.
    const hereSources = new Set(here.map((entry) => sourceOf(entry, true)));
    // The shared closure is file-wide by simple name: it can answer for this
    // module only when no def in the file holds the name and every re-export
    // of it elsewhere in the file says what one here does.
    if (
      location.module === '' &&
      own === undefined &&
      reexports.every((entry) => entry.module === '' || hereSources.has(sourceOf(entry, true)))
    ) {
      candidates.add(location.file);
      continue;
    }
    // Otherwise follow these exact receipts. A file-only target cannot
    // communicate an alias's changed symbol spelling.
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
  // The module's own file, not a prefix `resolveModulePath` fell back to.
  if (!target.endsWith(`/${name}.rs`) && !target.endsWith(`/${name}/mod.rs`)) return null;
  const workspace = workspaceFor(context!);
  const defs = workspace.definitionsByFile.get(parent)?.get(name) ?? [];
  const homonym = defs.some((def) => def.type !== 'Namespace') && onlyModuleItems(defs, workspace);
  return homonym ? [target, parent] : null;
}

/** The files an import target names. */
function targetFiles(target: string | readonly string[] | null): readonly string[] {
  if (target === null) return [];
  return typeof target === 'string' ? [target] : target;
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
  const published = workspace.globReexportsByFile.get(location.file)?.get(location.module) ?? [];
  const hits = rustFilesKnownToShareTarget(config, fromFile, location.file)
    ? follow(workspace.restrictedGlobsByFile.get(location.file)?.get(location.module) ?? [])
    : new Map<string, readonly string[]>();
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
  if (name !== 'lib.rs' && name !== 'main.rs') return false;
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
    if (target === null && cratePath.length === 1) return root;
    const parent =
      cratePath.length === 1
        ? root
        : resolveModulePath(cratePath.slice(0, -1), srcRoot, allFilePaths);
    return moduleHomonymTargets(target, parent, cratePath.at(-1), context) ?? target;
  }

  if (segments[0] === 'super' || segments[0] === 'self') {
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
