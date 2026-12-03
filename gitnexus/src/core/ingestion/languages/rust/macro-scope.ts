import type { BindingRef, ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  rustCrateMacros,
  rustLayoutChildFile,
  rustLayoutCrateRootOf,
  rustLayoutParentFile,
  rustMacroDefs,
  rustMacroFactsOf,
} from './import-target.js';

/**
 * `macro_rules!` names that reach a file without a `use`, bound into its module
 * scope after finalize (`ScopeResolutionIndexes.bindingAugmentations`):
 *
 * - textual scope: a macro defined in a module before `mod child;`, and the
 *   macros of a `#[macro_use] mod m;` declared before it, are in scope in
 *   `child` and its descendants, as they are in the rest of that module;
 * - `crate::m!()`: a `#[macro_export]` macro is an item of the crate root, so a
 *   crate-qualified invocation (whose reference name is the whole path,
 *   `query.ts`) binds it, while `crate::a::m!()` binds nothing (E0433).
 *
 * Modules are read off the file layout; a `#[path]` module is not visible here.
 */
export function populateRustMacroScopes(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  const files = new Set(parsedFiles.map((file) => file.filePath));
  const byPath = new Map(parsedFiles.map((file) => [file.filePath, file]));
  const context = { parsedFiles };
  const augmentations = indexes.bindingAugmentations as Map<string, Map<string, BindingRef[]>>;
  const bind = (file: ParsedFile, name: string, def: SymbolDefinition): void => {
    let scope = augmentations.get(file.moduleScope);
    if (scope === undefined) augmentations.set(file.moduleScope, (scope = new Map()));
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
    const own = new Set(rustMacroFactsOf(file).macros.map((fact) => fact.name));
    for (const def of [...inheritedBy(file.filePath), ...macroUseChildren(file, Infinity)]) {
      const name = def.qualifiedName?.split('.').pop();
      if (name !== undefined && !own.has(name)) bind(file, name, def);
    }
  };

  for (const file of parsedFiles) {
    bindTextualMacros(file);
    const root = rustLayoutCrateRootOf(file.filePath, context, files);
    if (root === null) continue;
    for (const site of file.referenceSites) {
      if (site.kind !== 'macro' || !site.name.startsWith('crate::')) continue;
      const tail = site.name.slice('crate::'.length);
      for (const def of rustCrateMacros(root, tail, context, files)) bind(file, site.name, def);
    }
  }
}

/** The module name a file module answers to (`a.rs`, `a/mod.rs` → `a`). */
function rustModuleName(path: string): string {
  const parts = path.split('/');
  const last = parts.at(-1) ?? '';
  return last === 'mod.rs' ? (parts.at(-2) ?? '') : last.replace(/\.rs$/, '');
}
