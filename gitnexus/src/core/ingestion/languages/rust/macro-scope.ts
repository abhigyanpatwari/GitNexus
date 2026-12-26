import type {
  BindingRef,
  ParsedFile,
  ParsedImport,
  ReferenceSite,
  Scope,
  SourcePosition,
  SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  rustCrateMacros,
  rustLayoutChildFile,
  rustLayoutParentFile,
  rustMacroDefs,
  rustMacroFactsOf,
  rustMacroPathImports,
  rustMacroPathIsCrateRoot,
  rustMacroPathModules,
  rustRootMacros,
} from './import-target.js';

import type { ImportResolutionWorkspace } from '../../scope-resolution/contract/scope-resolver.js';
import { canonicalRustIdent } from './visibility.js';

const precedes = (a: SourcePosition, b: SourcePosition): boolean =>
  a.startLine < b.startLine || (a.startLine === b.startLine && a.startCol < b.startCol);

function importedMacros(
  source: ParsedImport,
  scope: Scope,
  name: string,
  indexes: ScopeResolutionIndexes,
): readonly SymbolDefinition[] {
  const bindings = indexes.bindings.get(scope.id)?.get(name) ?? [];
  const linked = bindings.filter(
    (binding) =>
      binding.def.type === 'Macro' &&
      binding.via?.atRange !== undefined &&
      binding.via.atRange.startLine === source.atRange?.startLine &&
      binding.via.atRange.startCol === source.atRange.startCol,
  );
  if (linked.length) return linked.map((binding) => binding.def);
  // A local macro enters path scope through its use, including a renamed use.
  if (!('importedName' in source) || source.targetRaw !== source.importedName) return [];
  const local = scope.bindings.get(source.importedName) ?? [];
  // The last matching declaration wins (the target library has no findLast).
  let last: (typeof local)[number] | undefined;
  for (const binding of local) {
    const { def } = binding;
    if (
      def.type === 'Macro' &&
      def.declarationRange !== undefined &&
      source.atRange !== undefined &&
      precedes(def.declarationRange, source.atRange)
    ) {
      last = binding;
    }
  }
  return last === undefined ? [] : [last.def];
}

function qualifiedMacros(
  read: ParsedImport & { importedName: string },
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  context: ImportResolutionWorkspace,
  modules = rustMacroPathModules(file.filePath, read, context),
): readonly SymbolDefinition[] {
  const name = canonicalRustIdent(read.importedName);
  const defs = new Map<string, SymbolDefinition>();
  for (const { scope, source } of rustMacroPathImports(file.filePath, read, context, modules)) {
    for (const def of importedMacros(source, scope, name, indexes)) defs.set(def.nodeId, def);
  }
  return defs.size === 1 ? [...defs.values()] : [];
}

interface TextualMacro {
  readonly at: SourcePosition;
  readonly name: string;
  readonly def: SymbolDefinition;
}

const positionOrder = (a: SourcePosition, b: SourcePosition): number =>
  a.startLine - b.startLine || a.startCol - b.startCol;

function introducedMacros(defs: readonly SymbolDefinition[], at?: SourcePosition): TextualMacro[] {
  return defs.flatMap((def) => {
    const name = def.qualifiedName?.split('.').at(-1);
    const position = at ?? def.declarationRange;
    return name && position ? [{ name, def, at: position }] : [];
  });
}

function hasNestedMacro(
  site: ReferenceSite,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
): boolean {
  let scope = indexes.scopeTree.getScope(site.inScope);
  while (scope && scope.id !== file.moduleScope) {
    if (
      scope.bindings
        .get(site.name)
        ?.some(
          ({ def }) =>
            def.type === 'Macro' &&
            def.declarationRange &&
            precedes(def.declarationRange, site.atRange),
        )
    )
      return true;
    scope = scope.parent === null ? undefined : indexes.scopeTree.getScope(scope.parent);
  }
  return false;
}

function crateMacroRead(
  site: ReferenceSite,
  name: string,
): ParsedImport & { importedName: string } {
  return macroPathRead(site, site.name, name);
}

function macroPathRead(
  site: ReferenceSite,
  path: string,
  name: string,
): ParsedImport & { importedName: string } {
  return {
    kind: 'named',
    targetRaw: path,
    importedName: name,
    localName: name,
    declaredAtScope: site.inScope,
  };
}

/**
 * The macro a module path other than `crate::...` names (`self::m!`, `super::m!`,
 * `a::m!`): an item of the named module, which is a `use` of the macro in that
 * module, or a `#[macro_export]` macro when the path ends at the crate root.
 * A textual `macro_rules!` is no module item, so `self::m!` on one is E0433.
 */
function pathMacros(
  site: ReferenceSite,
  path: string,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  context: ImportResolutionWorkspace,
): readonly SymbolDefinition[] {
  const name = canonicalRustIdent(path.split('::').at(-1) ?? path);
  const read = macroPathRead(site, path, name);
  const modules = rustMacroPathModules(file.filePath, read, context);
  const imported = qualifiedMacros(read, file, indexes, context, modules);
  const exported = rustMacroPathIsCrateRoot(file.filePath, modules, context)
    ? rustCrateMacros(file.filePath, name, context)
    : rustRootMacros(modules, name, context);
  return imported.length > 0 && exported.length > 0 ? [] : [...imported, ...exported];
}

/**
 * `macro_rules!` names that reach a file without a `use`, bound into its module
 * scope after finalize (`ScopeResolutionIndexes.bindingAugmentations`):
 *
 * - textual scope: a macro defined in a module before `mod child;`, and the
 *   macros of a `#[macro_use] mod m;` declared before it, are in scope in
 *   `child` and its descendants, as they are in the rest of that module;
 * - `crate::m!()`: a `#[macro_export]` macro is an item of the crate root, so a
 *   crate-qualified invocation (whose reference name is the whole path,
 *   `query.ts`) binds it, while a nested path needs an import of the macro in the named module.
 *
 * Modules are read off the file layout; a `#[path]` module is not visible here.
 */
export function populateRustMacroScopes(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  resolutionConfig?: unknown,
): void {
  const files = new Set(parsedFiles.map((file) => file.filePath));
  const byPath = new Map(parsedFiles.map((file) => [file.filePath, file]));
  const context = { parsedFiles, allFilePaths: files, resolutionConfig };
  const augmentations = indexes.bindingAugmentations as Map<string, Map<string, BindingRef[]>>;
  const bind = (scopeId: string, name: string, def: SymbolDefinition): void => {
    let scope = augmentations.get(scopeId);
    if (scope === undefined) {
      scope = new Map();
      augmentations.set(scopeId, scope);
    }
    const refs = scope.get(name) ?? [];
    if (!refs.some((ref) => ref.def.nodeId === def.nodeId)) refs.push({ def, origin: 'import' });
    scope.set(name, refs);
  };

  const introductions = new Map<string, readonly TextualMacro[]>();
  const eventsOf = (file: ParsedFile): readonly TextualMacro[] => {
    const cached = introductions.get(file.filePath);
    if (cached) return cached;
    introductions.set(file.filePath, []);
    const events = introducedMacros(rustMacroDefs(file));
    for (const mod of rustMacroFactsOf(file).mods) {
      if (!mod.macroUse) continue;
      const path = rustLayoutChildFile(file.filePath, mod.name, context, files);
      const child = path === null ? undefined : byPath.get(path);
      if (!child) continue;
      const at = { startLine: mod.line, startCol: mod.column ?? 0 };
      for (const entry of eventsOf(child)) events.push({ ...entry, at });
    }
    events.sort((a, b) => positionOrder(a.at, b.at));
    introductions.set(file.filePath, events);
    return events;
  };

  const inherited = new Map<string, ReadonlyMap<string, SymbolDefinition>>();
  const inheritedBy = (path: string): ReadonlyMap<string, SymbolDefinition> => {
    const cached = inherited.get(path);
    if (cached) return cached;
    const visible = new Map<string, SymbolDefinition>();
    inherited.set(path, visible);
    const parentPath = rustLayoutParentFile(path, context, files);
    const parent = parentPath === null ? undefined : byPath.get(parentPath);
    if (!parent) return visible;
    const decl = rustMacroFactsOf(parent).mods.find((m) => m.name === rustModuleName(path));
    if (!decl) return visible;
    for (const [name, def] of inheritedBy(parent.filePath)) visible.set(name, def);
    const at = { startLine: decl.line, startCol: decl.column ?? 0 };
    for (const event of eventsOf(parent)) {
      if (!precedes(event.at, at)) break;
      visible.set(event.name, event.def);
    }
    return visible;
  };

  const bindTextualMacros = (file: ParsedFile): void => {
    const visible = new Map(inheritedBy(file.filePath));
    const events = eventsOf(file);
    const introduced = new Set(events.map((event) => event.name));
    for (const [name, def] of visible) {
      if (!introduced.has(name)) bind(file.moduleScope, name, def);
    }
    const sites = file.referenceSites.filter(
      (site) => site.kind === 'macro' && introduced.has(site.name),
    );
    sites.sort((a, b) => positionOrder(a.atRange, b.atRange));
    let next = 0;
    for (const site of sites) {
      while (next < events.length && precedes(events[next].at, site.atRange)) {
        const event = events[next];
        visible.set(event.name, event.def);
        next++;
      }
      const def = visible.get(site.name);
      if (def && def.filePath !== file.filePath && !hasNestedMacro(site, file, indexes))
        bind(site.inScope, site.name, def);
    }
  };

  const bindRawMacroAliases = (file: ParsedFile, invoked: ReadonlySet<string>): void => {
    for (const source of file.parsedImports) {
      if (
        !('importedName' in source && 'localName' in source) ||
        !source.targetRaw.startsWith('crate::')
      )
        continue;
      const name = canonicalRustIdent(source.localName);
      if (name === source.localName || !invoked.has(name)) continue;
      for (const def of qualifiedMacros(source, file, indexes, context))
        bind(source.declaredAtScope ?? file.moduleScope, name, def);
    }
  };

  const bindPathMacros = (file: ParsedFile): void => {
    const invoked = new Set<string>();
    for (const site of file.referenceSites) {
      if (site.kind !== 'macro') continue;
      invoked.add(site.name);
      if (!site.name.startsWith('crate::')) {
        bindWrittenPathMacros(site, file, indexes, context, bind);
        continue;
      }
      const tail = site.name.slice('crate::'.length);
      const name = canonicalRustIdent(tail.split('::').at(-1) ?? tail);
      const defs = tail.includes('::')
        ? qualifiedMacros(crateMacroRead(site, name), file, indexes, context)
        : rustCrateMacros(file.filePath, name, context);
      for (const def of defs) bind(site.inScope, site.name, def);
    }
    bindRawMacroAliases(file, invoked);
  };

  for (const file of parsedFiles) {
    bindTextualMacros(file);
    bindPathMacros(file);
  }
}

/**
 * The reference name of a scoped invocation other than `crate::...` is its tail.
 * Bind the written path under its own name so that macro-argument evaluation,
 * which looks a macro up by the path as written, finds the macro that path names.
 */
function bindWrittenPathMacros(
  site: ReferenceSite,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  context: ImportResolutionWorkspace,
  bind: (scopeId: string, name: string, def: SymbolDefinition) => void,
): void {
  const at = site.atRange;
  const path = rustMacroFactsOf(file).invocations?.[`${at.startLine}:${at.startCol}`]?.path;
  if (path === undefined || !isModuleMacroPath(path)) return;
  for (const def of pathMacros(site, path, file, indexes, context)) bind(site.inScope, path, def);
}

/**
 * A written macro path that names an item of a module or a crate root. `::name::m!` names the
 * crate `name` of the extern prelude, as `name::m!` does where no module of that name is in
 * scope; the crate root owns its `#[macro_export]` macros (`rustRootMacros`). `std::m!` names a
 * module only where the crate declares or imports one called `std` (which shadows the standard
 * crate in scope); `pathMacros` finds none otherwise, and none for the standard crate.
 */
function isModuleMacroPath(path: string): boolean {
  return path.includes('::');
}

/** The module name a file module answers to (`a.rs`, `a/mod.rs` → `a`). */
function rustModuleName(path: string): string {
  const parts = path.split('/');
  const last = parts.at(-1) ?? '';
  return last === 'mod.rs' ? (parts.at(-2) ?? '') : last.replace(/\.rs$/, '');
}
