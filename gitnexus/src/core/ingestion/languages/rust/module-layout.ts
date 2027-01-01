import type { ParsedFile, Scope } from 'gitnexus-shared';
import type { ImportResolutionContext } from '../../scope-resolution/contract/scope-resolver.js';
import { canonicalRustIdent } from './visibility.js';

/** Visibility and import resolution share the same file and scope indexes. */
export interface RustModuleLayout {
  readonly files: ReadonlyMap<string, ParsedFile>;
  readonly scopes: ReadonlyMap<string, Scope>;
  /** Inline module path (`a::b`) of a scope inside its file; `''` at file level. */
  readonly moduleOf: (scopeId: string) => string;
}

const layouts = new WeakMap<readonly ParsedFile[], RustModuleLayout>();

export function layoutFor(parsedFiles: readonly ParsedFile[]): RustModuleLayout {
  const cached = layouts.get(parsedFiles);
  if (cached) return cached;
  const scopes = new Map(
    parsedFiles.flatMap((file) => file.scopes.map((scope) => [scope.id, scope] as const)),
  );
  const moduleByScope = new Map<string, string>();
  const layout: RustModuleLayout = {
    files: new Map(parsedFiles.map((file) => [file.filePath, file])),
    scopes,
    moduleOf: (scopeId) => moduleAt(scopeId, scopes, moduleByScope),
  };
  layouts.set(parsedFiles, layout);
  return layout;
}

/** Stop at the nearest cached ancestor and fill the missing paths from parent to child. */
function moduleAt(
  scopeId: string,
  scopes: ReadonlyMap<string, Scope>,
  moduleByScope: Map<string, string>,
): string {
  const path: Scope[] = [];
  let current: string | null = scopeId;
  let module = '';
  while (current !== null) {
    const cached = moduleByScope.get(current);
    if (cached !== undefined) {
      module = cached;
      break;
    }
    const scope = scopes.get(current);
    if (!scope) break;
    // A parent cycle cannot describe a module path.
    if (path.length >= scopes.size) return '';
    path.push(scope);
    current = scope.parent;
  }
  path.reverse();
  for (const scope of path) {
    const own =
      scope.kind === 'Namespace'
        ? scope.ownedDefs
            .find((def) => def.type === 'Namespace')
            ?.qualifiedName?.split('.')
            .pop()
        : undefined;
    if (own) module = module ? `${module}::${own}` : own;
    moduleByScope.set(scope.id, module);
  }
  return module;
}

export function rustInlineScopePath(
  scope: string | undefined,
  parsedFiles: readonly ParsedFile[],
): string {
  return scope === undefined ? '' : moduleOf(layoutFor(parsedFiles), scope);
}

export function moduleOf(workspace: RustModuleLayout, scopeId: string): string {
  return workspace.moduleOf(scopeId).split('::').map(canonicalRustIdent).join('::');
}

/**
 * Whether the file layout makes `file` a crate root. `lib.rs`, `main.rs` and,
 * outside `src/`, a build script's `build.rs` are roots unless the parent module file declares
 * them: `lib` and `main` are ordinary module names, so `src/a/lib.rs` is the
 * module `a::lib` when `src/a.rs` or `src/a/mod.rs` says `mod lib;`. Without
 * Cargo metadata a `#[path]` module is not visible here; the Cargo-aware walk
 * models it.
 */
export function isLayoutCrateRoot(
  file: string,
  workspace: RustModuleLayout,
  files: ReadonlySet<string>,
) {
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
  const workspace = layoutFor(context.parsedFiles);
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
export function layoutRootsIn(
  dir: string,
  workspace: RustModuleLayout,
  files: ReadonlySet<string>,
): readonly string[] {
  return LAYOUT_ROOT_NAMES.map((name) => joinPath(dir, name)).filter(
    (root) => files.has(root) && isLayoutCrateRoot(root, workspace, files),
  );
}

export function firstExisting(
  candidates: readonly string[],
  files: ReadonlySet<string>,
): string | null {
  return candidates.find((file) => files.has(file)) ?? null;
}

export const joinPath = (dir: string, name: string): string =>
  dir === '' ? name : `${dir}/${name}`;

export function findSrcRoot(filePath: string): string {
  const normalized = filePath.replaceAll('\\', '/');
  const srcIdx = normalized.lastIndexOf('/src/');
  if (srcIdx !== -1) return normalized.slice(0, srcIdx + 4); // includes trailing /src
  if (normalized.startsWith('src/')) return 'src';
  return '';
}
