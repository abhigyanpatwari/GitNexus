import type {
  CaptureMatch,
  ParsedFile,
  ParsedImport,
  Range,
  Scope,
  ScopeId,
  ScopeTree,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ImportResolutionWorkspace } from '../../scope-resolution/contract/scope-resolver.js';
import { rustCargoTargetRoots, rustFilesShareCargoTarget } from './cargo-targets.js';
import { rustNearestLayoutCrateRoot } from './import-target.js';

const RUST_TYPE_NAMESPACE: ReadonlySet<string> = new Set([
  'Namespace',
  'Enum',
  'Trait',
  'TypeAlias',
]);
const TYPE: readonly string[] = ['type'];
const VALUE: readonly string[] = ['value'];
const MACRO: readonly string[] = ['macro'];
// A unit or tuple struct also names its constructor; a braced one does not.
// `struct X {}`, with no named field to show it, claims both: it may refuse a
// homonym fn another glob supplies, an edge lost, never a wrong one.
const TYPE_AND_VALUE: readonly string[] = ['type', 'value'];
const INVISIBLE: readonly string[] = [];

/**
 * The namespaces an item's name occupies for a glob in `importingFile`: a
 * `mod x` (types), a `fn x` (values) and a `macro_rules! x` (macros) of one
 * name coexist, so two globs supplying them do not collide (E0659 needs one
 * namespace). A glob skips an item whose visibility leaves the importer out,
 * so such an item claims none: it is not imported and cannot make a name
 * ambiguous.
 */
export function rustWildcardCollisionNamespaces(
  def: SymbolDefinition,
  importingFile: string,
  workspace: ImportResolutionWorkspace,
): readonly string[] {
  if (!rustVisibilityAdmits(def, importingFile, workspace)) return INVISIBLE;
  if (def.type === 'Struct') {
    return bracedStructs(workspace.parsedFiles).has(def.nodeId) ? TYPE : TYPE_AND_VALUE;
  }
  if (RUST_TYPE_NAMESPACE.has(def.type)) return TYPE;
  return def.type === 'Macro' ? MACRO : VALUE;
}

const BRACED_STRUCTS = new WeakMap<readonly ParsedFile[], ReadonlySet<string>>();

/** Structs with a named field, which only a braced struct has. */
function bracedStructs(parsedFiles: readonly ParsedFile[]): ReadonlySet<string> {
  let braced = BRACED_STRUCTS.get(parsedFiles);
  if (braced !== undefined) return braced;
  braced = new Set(
    parsedFiles.flatMap((file) => {
      const fields = file.localDefs.flatMap((def) =>
        def.type === 'Property' && def.declarationRange !== undefined ? [def.declarationRange] : [],
      );
      return file.localDefs
        .filter(
          (def) =>
            def.type === 'Struct' &&
            fields.some((field) => def.declarationRange && contains(def.declarationRange, field)),
        )
        .map((def) => def.nodeId);
    }),
  );
  BRACED_STRUCTS.set(parsedFiles, braced);
  return braced;
}

const contains = (outer: Range, inner: Range): boolean =>
  (outer.startLine < inner.startLine ||
    (outer.startLine === inner.startLine && outer.startCol <= inner.startCol)) &&
  (inner.endLine < outer.endLine ||
    (inner.endLine === outer.endLine && inner.endCol <= outer.endCol));

/**
 * Is `file` inside the module `def`'s visibility reaches
 * (`SymbolDefinition.restrictedVisibility`)? Cargo says which files share a
 * crate and where its root sits; otherwise the file layout does. A `mod.rs`,
 * `lib.rs`, `main.rs` or `build.rs` holds its directory's modules, `a.rs`
 * those under `a/`, and a crate root at the repository root every file. The
 * declaring file itself is inside, inline modules included. `#[path]` reads as
 * outside.
 */
function rustVisibilityAdmits(
  def: SymbolDefinition,
  file: string,
  workspace: ImportResolutionWorkspace,
): boolean {
  return rustRestrictionAdmits(def.restrictedVisibility, def.filePath, file, workspace);
}

/** Is `file` inside `restriction`, a visibility written in `declaringFile`? */
export function rustRestrictionAdmits(
  restriction: string | undefined,
  declaringFile: string,
  file: string,
  workspace: ImportResolutionWorkspace,
): boolean {
  if (restriction === undefined || file === declaringFile) return true;
  const [head, ...rest] = restriction.split('::');
  if (head !== 'crate') return isWithin(file, rustModuleDir(declaringFile), [head!, ...rest]);
  const shared = rustFilesShareCargoTarget(workspace.resolutionConfig, declaringFile, file);
  if (shared === false || (shared === true && rest.length === 0)) return shared;
  return rustCrateDirs(declaringFile, workspace).some((dir) => isWithin(file, dir, rest));
}

/** Is `file` in the module `path` names from the module whose files are in `dir`? */
function isWithin(file: string, dir: string, path: readonly string[]): boolean {
  for (const segment of path) {
    if (segment === 'super') dir = dir.slice(0, dir.lastIndexOf('/', dir.length - 2) + 1);
    else if (segment !== 'self') dir += `${segment}/`;
  }
  return file.startsWith(dir) || (dir !== '' && file === `${dir.slice(0, -1)}.rs`);
}

/** The directories `file`'s crates keep their root modules in. */
function rustCrateDirs(file: string, workspace: ImportResolutionWorkspace): readonly string[] {
  const roots = rustCargoTargetRoots(workspace.resolutionConfig, file);
  if (roots !== undefined) return [...roots].map(rustModuleDir);
  const dir = rustCrateDir(file);
  if (dir !== '') return [dir];
  const root = rustNearestLayoutCrateRoot(file, workspace, workspace.allFilePaths);
  return [root === null ? '' : rustModuleDir(root)];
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
 * `''` for a file outside any `src/`.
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
