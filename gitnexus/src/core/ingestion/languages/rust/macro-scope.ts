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
  rustLayoutCrateRootOf,
  rustLayoutParentFile,
  rustMacroDefs,
  rustMacroFactsOf,
  rustMacroPathImports,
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
): readonly SymbolDefinition[] {
  const name = canonicalRustIdent(read.importedName);
  const defs = new Map<string, SymbolDefinition>();
  for (const { scope, source } of rustMacroPathImports(file.filePath, read, context)) {
    for (const def of importedMacros(source, scope, name, indexes)) defs.set(def.nodeId, def);
  }
  return defs.size === 1 ? [...defs.values()] : [];
}

function firstLocalMacroPositions(file: ParsedFile): ReadonlyMap<string, SourcePosition> {
  const positions = new Map<string, SourcePosition>();
  for (const def of rustMacroDefs(file)) {
    const name = def.qualifiedName?.split('.').at(-1);
    if (name && def.declarationRange && !positions.has(name))
      positions.set(name, def.declarationRange);
  }
  return positions;
}

function crateMacroRead(
  site: ReferenceSite,
  name: string,
): ParsedImport & { importedName: string } {
  return {
    kind: 'named',
    targetRaw: site.name,
    importedName: name,
    localName: name,
    declaredAtScope: site.inScope,
  };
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

  const lent = new Map<string, readonly SymbolDefinition[]>();
  /** The macros a `#[macro_use] mod` lends its parent: its own and those it is lent. */
  const lentBy = (path: string): readonly SymbolDefinition[] => {
    const cached = lent.get(path);
    if (cached !== undefined) return cached;
    lent.set(path, []);
    const file = byPath.get(path);
    const own = file === undefined ? [] : rustMacroDefs(file);
    const result = [...own, ...(file === undefined ? [] : macroUseChildren(file, Infinity))];
    lent.set(path, result);
    return result;
  };
  /** Macros `file`'s `#[macro_use]` children declared before `line` lend it. */
  const macroUseChildren = (file: ParsedFile, line: number): readonly SymbolDefinition[] =>
    rustMacroFactsOf(file).mods.flatMap((mod) => {
      if (!mod.macroUse || mod.line >= line) return [];
      const child = rustLayoutChildFile(file.filePath, mod.name, context, files);
      return child === null ? [] : lentBy(child);
    });

  const inherited = new Map<string, readonly SymbolDefinition[]>();
  /** Macros textually in scope where the parent module declares `path`. */
  const inheritedBy = (path: string): readonly SymbolDefinition[] => {
    const cached = inherited.get(path);
    if (cached !== undefined) return cached;
    inherited.set(path, []);
    const parentPath = rustLayoutParentFile(path, context, files);
    const parent = parentPath === null ? undefined : byPath.get(parentPath);
    const decl =
      parent === undefined
        ? undefined
        : rustMacroFactsOf(parent).mods.find((mod) => mod.name === rustModuleName(path));
    const result =
      parent === undefined || decl === undefined
        ? []
        : [
            ...inheritedBy(parent.filePath),
            ...rustMacroDefs(parent, (fact) => fact.line < decl.line),
            ...macroUseChildren(parent, decl.line),
          ];
    inherited.set(path, result);
    return result;
  };

  const bindTextualMacros = (file: ParsedFile): void => {
    const firstLocal = firstLocalMacroPositions(file);
    const inherited = new Map<string, SymbolDefinition>();
    for (const def of [...inheritedBy(file.filePath), ...macroUseChildren(file, Infinity)]) {
      const name = def.qualifiedName?.split('.').pop();
      if (name) inherited.set(name, def);
    }
    for (const [name, def] of inherited) {
      if (!firstLocal.has(name)) bind(file.moduleScope, name, def);
    }
    for (const site of file.referenceSites) {
      if (site.kind !== 'macro') continue;
      const local = firstLocal.get(site.name);
      const def = inherited.get(site.name);
      if (local && def && precedes(site.atRange, local)) bind(site.inScope, site.name, def);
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
    const root = rustLayoutCrateRootOf(file.filePath, context, files);
    if (root === null) return;
    const invoked = new Set<string>();
    for (const site of file.referenceSites) {
      if (site.kind !== 'macro') continue;
      invoked.add(site.name);
      if (!site.name.startsWith('crate::')) continue;
      const tail = site.name.slice('crate::'.length);
      const name = canonicalRustIdent(tail.split('::').at(-1) ?? tail);
      const defs = tail.includes('::')
        ? qualifiedMacros(crateMacroRead(site, name), file, indexes, context)
        : rustCrateMacros(root, name, context, files);
      for (const def of defs) bind(site.inScope, site.name, def);
    }
    bindRawMacroAliases(file, invoked);
  };

  for (const file of parsedFiles) {
    bindTextualMacros(file);
    bindPathMacros(file);
  }
}

/** The module name a file module answers to (`a.rs`, `a/mod.rs` → `a`). */
function rustModuleName(path: string): string {
  const parts = path.split('/');
  const last = parts.at(-1) ?? '';
  return last === 'mod.rs' ? (parts.at(-2) ?? '') : last.replace(/\.rs$/, '');
}
