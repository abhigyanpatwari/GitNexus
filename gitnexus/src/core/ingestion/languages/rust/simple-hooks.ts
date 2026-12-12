import type {
  CaptureMatch,
  ParsedImport,
  Scope,
  ScopeId,
  ScopeTree,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ImportResolutionWorkspace } from '../../scope-resolution/contract/scope-resolver.js';
import { rustCargoTargetRoots, rustFilesShareCargoTarget } from './cargo-targets.js';
import { rustNearestLayoutCrateRoot, rustInlineScopePath } from './import-target.js';
import { rustLogicalVisibility } from './module-tree.js';

const RUST_TYPE_NAMESPACE: ReadonlySet<string> = new Set([
  'Namespace',
  'Enum',
  'Trait',
  'TypeAlias',
]);
const TYPE: readonly string[] = ['type'];
const VALUE: readonly string[] = ['value'];
const MACRO: readonly string[] = ['macro'];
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
  importingScope?: ScopeId,
  source?: ParsedImport,
): readonly string[] {
  if (
    !rustRestrictionAdmits(
      def.restrictedVisibility,
      def.filePath,
      importingFile,
      workspace,
      importingScope,
      source,
    )
  )
    return INVISIBLE;
  if (def.type === 'Struct') {
    if (def.typeNamespaceOnly) return TYPE;
    const restricted = def.valueNamespaceRestrictions?.some(
      (restriction) =>
        !rustRestrictionAdmits(
          restriction,
          def.filePath,
          importingFile,
          workspace,
          importingScope,
          source,
        ),
    );
    return restricted ? TYPE : TYPE_AND_VALUE;
  }
  if (RUST_TYPE_NAMESPACE.has(def.type)) return TYPE;
  return def.type === 'Macro' ? MACRO : VALUE;
}

/** Visibility first follows the logical module under its selected crate root.
 * Standalone files without module declarations retain their layout context. */
export function rustRestrictionAdmits(
  restriction: string | undefined,
  declaringFile: string,
  file: string,
  workspace: ImportResolutionWorkspace,
  importingScope?: ScopeId,
  source?: ParsedImport,
): boolean {
  if (restriction === undefined) return true;
  const inline = rustInlineScopePath(importingScope, workspace.parsedFiles);
  const logical = rustLogicalVisibility(
    restriction,
    declaringFile,
    file,
    inline,
    source,
    workspace,
  );
  if (logical !== undefined) return logical;
  const shared = rustFilesShareCargoTarget(workspace.resolutionConfig, declaringFile, file);
  if (shared === false) return false;
  if (shared === undefined && rustCrateDir(file) !== rustCrateDir(declaringFile)) return false;
  const [head, ...rest] = restriction.split('::');
  if (head === 'crate' && rest.length === 0 && shared === true) return true;
  if (head === 'crate')
    return rustCrateDirs(declaringFile, workspace).some((dir) => isWithin(file, inline, dir, rest));
  return isWithin(file, inline, rustModuleDir(declaringFile, workspace), [head!, ...rest]);
}

function isWithin(file: string, inline: string, dir: string, path: readonly string[]): boolean {
  for (const segment of path) {
    if (segment === 'super') dir = dir.slice(0, dir.lastIndexOf('/', dir.length - 2) + 1);
    else if (segment !== 'self') dir += `${segment}/`;
  }
  const moduleDir = file.replace(/(?:\/|^)(?:mod|lib|main)\.rs$/, '/').replace(/\.rs$/, '/');
  return `${moduleDir}${inline.replaceAll('::', '/')}/`.startsWith(dir);
}

/** The directories `file`'s crates keep their root modules in. */
function rustCrateDirs(file: string, workspace: ImportResolutionWorkspace): readonly string[] {
  const roots = rustCargoTargetRoots(workspace.resolutionConfig, file);
  if (roots !== undefined)
    return [...roots].map((root) => root.slice(0, root.lastIndexOf('/') + 1));
  const dir = rustCrateDir(file);
  if (dir !== '') return [dir];
  const root = rustNearestLayoutCrateRoot(file, workspace, workspace.allFilePaths);
  return [root === null ? '' : root.slice(0, root.lastIndexOf('/') + 1)];
}

/** The directory holding the files of `moduleFile`'s child modules. */
function rustModuleDir(moduleFile: string, workspace: ImportResolutionWorkspace): string {
  const slash = moduleFile.lastIndexOf('/');
  const name = moduleFile.slice(slash + 1);
  const root = rustCargoTargetRoots(workspace.resolutionConfig, moduleFile)?.has(moduleFile);
  return root ||
    ['mod.rs', 'lib.rs', 'main.rs'].includes(name) ||
    (name === 'build.rs' && rustCrateDir(moduleFile) === '')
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
