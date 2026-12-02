import type {
  CaptureMatch,
  ParsedFile,
  ParsedImport,
  Scope,
  ScopeId,
  ScopeTree,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import { rustCargoSharedTargetRoots, rustFilesShareCargoTarget } from './cargo-targets.js';
import { canonicalRustIdent } from './visibility.js';

const RUST_TYPE_NAMESPACE: ReadonlySet<string> = new Set([
  'Namespace',
  'Enum',
  'Trait',
  'TypeAlias',
]);
const TYPE: readonly string[] = ['type'];
const VALUE: readonly string[] = ['value'];
const MACRO: readonly string[] = ['macro'];
// A unit or tuple struct also names its constructor; a braced struct or union
// sets `typeNamespaceOnly: true` and occupies only the type namespace.
const TYPE_AND_VALUE: readonly string[] = ['type', 'value'];
const INVISIBLE: readonly string[] = [];

const scopeModuleCache = new WeakMap<readonly ParsedFile[], ReadonlyMap<ScopeId, string>>();

function modulePathForScope(
  scopeId: ScopeId | undefined,
  parsedFiles: readonly ParsedFile[] | undefined,
): string {
  if (scopeId === undefined || parsedFiles === undefined) return '';
  let byScope = scopeModuleCache.get(parsedFiles);
  if (byScope === undefined) {
    const scopes = new Map<ScopeId, Scope>();
    for (const file of parsedFiles) {
      for (const scope of file.scopes) scopes.set(scope.id, scope);
    }
    const built = new Map<ScopeId, string>();
    const compute = (id: ScopeId): string => {
      const cached = built.get(id);
      if (cached !== undefined) return cached;
      const scope = scopes.get(id);
      if (scope === undefined) return '';
      const parent = scope.parent === null ? '' : compute(scope.parent);
      const ownRaw =
        scope.kind === 'Namespace'
          ? scope.ownedDefs
              .find((def) => def.type === 'Namespace')
              ?.qualifiedName?.split('.')
              .pop()
          : undefined;
      const own = ownRaw === undefined ? undefined : canonicalRustIdent(ownRaw);
      const path = [parent, own].filter(Boolean).join('::');
      built.set(id, path);
      return path;
    };
    for (const id of scopes.keys()) compute(id);
    scopeModuleCache.set(parsedFiles, (byScope = built));
  }
  return byScope.get(scopeId) ?? '';
}

/**
 * The namespaces an item's name occupies for a glob in `importingFile`: a
 * `mod x` / braced `struct x {}` (types), a `fn x` (values), and a
 * `macro_rules! x` (macros) of one name coexist, so two globs supplying them
 * do not collide (E0659 needs one namespace). A unit/tuple struct claims both
 * type and value. A glob skips an item whose visibility leaves the importer out.
 */
export function rustWildcardCollisionNamespaces(
  def: SymbolDefinition,
  importingFile: string,
  importingScope?: ScopeId,
  parsedFiles?: readonly ParsedFile[],
  resolutionConfig?: unknown,
): readonly string[] {
  if (!rustVisibilityAdmits(def, importingFile, importingScope, parsedFiles, resolutionConfig)) {
    return INVISIBLE;
  }
  if (def.type === 'Struct') return def.typeNamespaceOnly === true ? TYPE : TYPE_AND_VALUE;
  if (RUST_TYPE_NAMESPACE.has(def.type)) return TYPE;
  return def.type === 'Macro' ? MACRO : VALUE;
}

/**
 * True when `(importingFile, importingScope)` sits inside the module `def`'s
 * `restrictedVisibility` reaches. Supports `'crate'`, `'crate::...'`,
 * `'self'`, `'self::...'`, and `'super::...'`, using Cargo target roots when
 * available and layout heuristics otherwise.
 */
export function rustVisibilityAdmits(
  def: SymbolDefinition,
  importingFile: string,
  importingScope?: ScopeId,
  parsedFiles?: readonly ParsedFile[],
  resolutionConfig?: unknown,
): boolean {
  const restriction = def.restrictedVisibility;
  if (restriction === undefined) return true;

  const importingModule = modulePathForScope(importingScope, parsedFiles);
  const sharedRoots = rustCargoSharedTargetRoots(resolutionConfig, def.filePath, importingFile);
  if (restriction === 'crate') {
    if (sharedRoots !== undefined) return sharedRoots.length > 0;
    return rustCrateDir(importingFile) === rustCrateDir(def.filePath);
  }

  const parts = restriction.split('::').filter(Boolean).map(canonicalRustIdent);
  const head = parts[0];
  if (head === 'crate') {
    const rest = parts.slice(1);
    let crateDirs: readonly string[];
    if (sharedRoots !== undefined) {
      if (sharedRoots.length === 0) return false;
      crateDirs = [...new Set(sharedRoots.map(rustModuleDir))];
    } else {
      const defCrate = rustCrateDir(def.filePath);
      if (defCrate !== rustCrateDir(importingFile)) return false;
      crateDirs = [defCrate];
    }
    return crateDirs.some((crateDir) =>
      moduleSubtreeAdmits(crateDir, rest, importingFile, importingModule, crateDir),
    );
  }

  if (sharedRoots !== undefined && sharedRoots.length === 0) return false;

  const baseDir = rustModuleDir(def.filePath);
  if (head === 'self') {
    const inlineSegments = parts.slice(1);
    if (inlineSegments.length === 0) {
      if (importingFile === def.filePath) return true;
      if (sharedRoots === undefined && baseDir === '' && rustCrateDir(importingFile) !== '') {
        return false;
      }
      return baseDir === '' || importingFile.startsWith(baseDir);
    }
    const inlineTarget = inlineSegments.join('::');
    if (importingFile === def.filePath) {
      return (
        importingModule === inlineTarget || importingModule.startsWith(`${inlineTarget}::`)
      );
    }
    return moduleSubtreeAdmits(
      baseDir,
      inlineSegments,
      importingFile,
      importingModule,
      rustCrateDir(def.filePath),
    );
  }

  if (head === 'super') {
    let ups = 0;
    while (parts[ups] === 'super') ups++;
    const tail = parts.slice(ups);
    const floorDirs =
      sharedRoots !== undefined && sharedRoots.length > 0
        ? sharedRoots.map(rustModuleDir)
        : [rustCrateDir(def.filePath)];
    const minLen = Math.min(...floorDirs.map((d) => d.length));
    let dir = baseDir;
    for (let i = 0; i < ups; i++) {
      if (dir.length <= minLen) break;
      dir = dir.slice(0, dir.lastIndexOf('/', dir.length - 2) + 1);
    }
    return moduleSubtreeAdmits(dir, tail, importingFile, importingModule, floorDirs[0] ?? '');
  }

  return false;
}

function moduleSubtreeAdmits(
  baseDir: string,
  segments: readonly string[],
  importingFile: string,
  importingModule: string,
  crateDir: string,
): boolean {
  if (segments.length === 0) {
    if (baseDir === '') return rustCrateDir(importingFile) === crateDir;
    return (
      importingFile.startsWith(baseDir) ||
      importingFile === `${baseDir.slice(0, -1)}.rs`
    );
  }
  const targetDir = `${baseDir}${segments.join('/')}/`;
  const targetFile = `${targetDir.slice(0, -1)}.rs`;
  if (importingFile.startsWith(targetDir) || importingFile === targetFile) {
    return true;
  }
  for (let i = 0; i < segments.length; i++) {
    const prefixDir = i === 0 ? baseDir : `${baseDir}${segments.slice(0, i).join('/')}/`;
    if (rustModuleDir(importingFile) === prefixDir) {
      const restInline = segments.slice(i).join('::');
      return importingModule === restInline || importingModule.startsWith(`${restInline}::`);
    }
  }
  return false;
}

/** The directory holding the files of `moduleFile`'s child modules. */
function rustModuleDir(moduleFile: string): string {
  const slash = moduleFile.lastIndexOf('/');
  return ['mod.rs', 'lib.rs', 'main.rs', 'build.rs'].includes(moduleFile.slice(slash + 1))
    ? moduleFile.slice(0, slash + 1)
    : `${moduleFile.slice(0, -'.rs'.length)}/`;
}

/**
 * The directory a file's crate keeps its modules in, by the layout: the `src/`
 * its crate root sits in, or `src/bin/<name>/` for a file of the binary crate
 * `src/bin/<name>.rs` (or `src/bin/<name>/main.rs`), as `module-path.ts` reads it.
 */
function rustCrateDir(file: string): string {
  const src = file.lastIndexOf('/src/');
  let dir = '';
  if (src !== -1) dir = file.slice(0, src + '/src/'.length);
  else if (file.startsWith('src/')) dir = 'src/';
  const rest = file.slice(dir.length);
  if (dir === '' || !rest.startsWith('bin/')) return dir;
  const slash = rest.indexOf('/', 'bin/'.length);
  return `${dir}${slash === -1 ? rest.slice(0, -'.rs'.length) : rest.slice(0, slash)}/`;
}

export function rustBindingScopeFor(
  decl: CaptureMatch,
  innermost: Scope,
  _tree: ScopeTree,
): ScopeId | null {
  // Keep self typeBindings in the method's Function scope so
  // populateRustOwners can match Method defs to their receiver types.
  if (decl['@type-binding.self'] !== undefined) {
    return innermost.id;
  }
  return null;
}

/**
 * Rust `use` statements inside a function body should attach at function scope,
 * not module scope. If the innermost scope is a Function, attach there.
 */
export function rustImportOwningScope(
  _imp: ParsedImport,
  innermost: Scope,
  _tree: ScopeTree,
): ScopeId | null {
  if (innermost.kind === 'Function') {
    return innermost.id;
  }
  return null;
}

export function rustReceiverBinding(functionScope: Scope): TypeRef | null {
  if (functionScope.kind !== 'Function') return null;
  for (const binding of functionScope.typeBindings.values()) {
    if (binding.source === 'self') return binding;
  }
  return null;
}
