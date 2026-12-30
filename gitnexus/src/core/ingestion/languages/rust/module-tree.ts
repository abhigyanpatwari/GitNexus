import path from 'node:path';
import type { ParsedFile, ParsedImport } from 'gitnexus-shared';
import type { ImportResolutionWorkspace } from '../../scope-resolution/contract/scope-resolver.js';
import {
  rustCargoTargetRoots,
  rustCargoExternalRoots,
  RustLayoutCrateName,
  rustCargoModuleDeclarations,
  rustModuleConflicts,
  rustUsesRelativeImportPaths,
  type RustModuleLocation,
} from './cargo-targets.js';
import { childFiles, inlineDirectory, type RustModuleDeclaration } from './cargo-module-files.js';
import { canonicalRustIdent } from './visibility.js';

/** An occurrence of a module. Two targets may compile the same source file. */
interface Module extends RustModuleLocation {
  readonly root: string;
  readonly cfg?: string;
  readonly parent?: Module;
  readonly segment?: string;
  readonly children: Map<string, Module[]>;
  readonly childDir: string;
  readonly attributeDir: string;
}

interface Tree {
  remaining: number;
  complete: boolean;
  readonly roots: Map<string, Module>;
  readonly locations: Map<string, Module[]>;
  readonly conflicts: ReadonlySet<string>;
}

const cache = new WeakMap<
  readonly ParsedFile[],
  { readonly config: unknown; readonly paths: ReadonlySet<string>; readonly tree: Tree }
>();
const keyOf = (file: string, module: string) => `${file}\0${module}`;
const maxModules = 100_000;

function declarationsByFile(
  workspace: ImportResolutionWorkspace,
): Map<string, Map<string, RustModuleDeclaration[]>> {
  const declarations = new Map<string, Map<string, RustModuleDeclaration[]>>();
  const files =
    rustCargoModuleDeclarations(workspace.resolutionConfig) ??
    new Map(
      workspace.parsedFiles.flatMap((file) => {
        const facts = file.captureSideChannel as
          | { moduleDeclarations?: RustModuleDeclaration[] }
          | undefined;
        return Array.isArray(facts?.moduleDeclarations)
          ? [[file.filePath, facts.moduleDeclarations] as const]
          : [];
      }),
    );
  for (const [file, entries] of files) {
    const byOwner = new Map<string, RustModuleDeclaration[]>();
    declarations.set(file, byOwner);
    for (const declaration of entries) {
      let items = byOwner.get(declaration.owner);
      if (items === undefined) {
        items = [];
        byOwner.set(declaration.owner, items);
      }
      items.push(declaration);
    }
  }
  return declarations;
}

function childModules(
  at: Module,
  decl: RustModuleDeclaration,
  files: ReadonlySet<string>,
  conflicts: ReadonlySet<string>,
): Module[] {
  if (decl.inline) {
    const dir = inlineDirectory(decl, at);
    return [
      {
        ...at,
        module: [at.module, decl.name].filter(Boolean).join('::'),
        parent: at,
        segment: decl.name,
        children: new Map(),
        childDir: dir,
        attributeDir: dir,
      },
    ];
  }
  const candidates = childFiles(decl, at.childDir, at.attributeDir);
  const selected = candidates.filter((file) => files.has(file));
  // The inventory can veto an implicit lookup. It cannot supply a module
  // omitted from the scan, including a file selected by a path attribute.
  const conflicting =
    at.conflicting ||
    decl.conflicting ||
    selected.length > 1 ||
    (candidates.length > 1 && conflicts.has(candidates[0]));
  return selected.map((file) => {
    const dir = path.posix.dirname(file);
    const ownsDir = decl.path !== undefined || path.posix.basename(file) === 'mod.rs';
    return {
      file,
      module: '',
      root: at.root,
      parent: at,
      segment: decl.name,
      declarationStart: decl.declarationStart,
      ...(decl.cfg && { cfg: decl.cfg }),
      children: new Map(),
      childDir: ownsDir ? dir : file.slice(0, -3),
      attributeDir: dir,
      ...(conflicting && { conflicting: true as const }),
    };
  });
}

/** A parent may own its directory or its file stem. Follow its inline
 * declarations under both layouts before classifying external files as roots. */
function collectPossibleChildren(
  file: string,
  byOwner: ReadonlyMap<string, RustModuleDeclaration[]>,
  children: Set<string>,
): boolean {
  const dir = path.posix.dirname(file);
  const pending = [dir, file.slice(0, -3)].map((childDir) => ({
    owner: '',
    childDir,
    attributeDir: dir,
  }));
  const seen = new Set<string>();
  for (let at = pending.pop(); at !== undefined; at = pending.pop()) {
    const key = keyOf(at.owner, at.childDir);
    if (seen.has(key)) continue;
    if (seen.size >= 2 * maxModules) return false;
    seen.add(key);
    for (const decl of byOwner.get(at.owner) ?? []) {
      if (decl.inline) {
        const owner = [at.owner, decl.name].filter(Boolean).join('::');
        const dir = inlineDirectory(decl, at);
        pending.push({ owner, childDir: dir, attributeDir: dir });
      } else {
        for (const child of childFiles(decl, at.childDir, at.attributeDir)) children.add(child);
      }
    }
  }
  return true;
}

/** Known Cargo roots first. Without a manifest a parentless file declaring
 * modules can be a custom root; file layout must actually connect its children. */
function rootsFor(
  workspace: ImportResolutionWorkspace,
  declarations: ReturnType<typeof declarationsByFile>,
): Set<string> | undefined {
  const files = [...declarations.keys()];
  const roots = new Set(
    files.flatMap((file) => [...(rustCargoTargetRoots(workspace.resolutionConfig, file) ?? [])]),
  );
  if (roots.size > 0) return roots;
  const children = new Set<string>();
  for (const [file, byOwner] of declarations) {
    if (!collectPossibleChildren(file, byOwner, children)) return undefined;
  }
  for (const [file, byOwner] of declarations) {
    if (children.has(file)) continue;
    const basename = path.posix.basename(file);
    if (['lib.rs', 'main.rs', 'build.rs'].includes(basename) || byOwner.size > 0) roots.add(file);
  }
  return roots;
}

function addRoot(
  tree: Tree,
  root: string,
  declarations: ReturnType<typeof declarationsByFile>,
  files: ReadonlySet<string>,
): void {
  const dir = path.posix.dirname(root);
  const first: Module = {
    file: root,
    module: '',
    root,
    children: new Map(),
    childDir: dir,
    attributeDir: dir,
  };
  const pending: { node: Module; leaving?: boolean }[] = [{ node: first }];
  const active = new Set<string>();
  const nodes: Module[] = [];
  while (pending.length > 0) {
    const { node, leaving } = pending.pop()!;
    const key = keyOf(node.file, node.module);
    if (leaving) {
      active.delete(key);
      continue;
    }
    // Cyclic inclusions and explosive repeated #[path] subtrees have no bounded module proof.
    if (active.has(key) || --tree.remaining < 0) {
      tree.complete = false;
      return;
    }
    active.add(key);
    nodes.push(node);
    pending.push({ node, leaving: true });
    for (const decl of declarations.get(node.file)?.get(node.module) ?? []) {
      const children = childModules(node, decl, files, tree.conflicts);
      node.children.set(decl.name, [...(node.children.get(decl.name) ?? []), ...children]);
      pending.push(...children.map((child) => ({ node: child })));
    }
  }
  tree.roots.set(root, first);
  for (const node of nodes) {
    const key = keyOf(node.file, node.module);
    let found = tree.locations.get(key);
    if (found === undefined) {
      found = [];
      tree.locations.set(key, found);
    }
    found.push(node);
  }
}

function treeFor(workspace: ImportResolutionWorkspace): Tree {
  const previous = cache.get(workspace.parsedFiles);
  if (previous?.paths === workspace.allFilePaths && previous.config === workspace.resolutionConfig)
    return previous.tree;
  const declarations = declarationsByFile(workspace);
  const roots = rootsFor(workspace, declarations);
  const tree: Tree = {
    roots: new Map(),
    locations: new Map(),
    remaining: maxModules,
    complete: roots !== undefined,
    conflicts: new Set(rustModuleConflicts(workspace.resolutionConfig)),
  };
  const files = new Set([...workspace.allFilePaths, ...declarations.keys()]);
  for (const root of roots ?? []) addRoot(tree, root, declarations, files);
  cache.set(workspace.parsedFiles, {
    tree,
    paths: workspace.allFilePaths,
    config: workspace.resolutionConfig,
  });
  return tree;
}

function step(nodes: readonly Module[], path: readonly string[]): readonly Module[] {
  let at = nodes;
  for (const part of path) {
    if (part === 'self') continue;
    if (part === 'super') at = at.flatMap((node) => node.parent ?? []);
    else at = at.flatMap((node) => node.children.get(part) ?? []);
  }
  return at;
}

function siblingLibrary(
  tree: Tree,
  viewer: Module,
  head: string,
  config: unknown,
): Module | null | undefined {
  if (
    !(config instanceof RustLayoutCrateName) ||
    config.name !== head ||
    viewer.root !== 'src/main.rs'
  )
    return undefined;
  const sibling = tree.roots.get('src/lib.rs');
  if (sibling === undefined) return undefined;
  // Without a manifest any other library can be renamed to this same crate name.
  const alternatives = [...tree.roots.keys()].some(
    (root) => root !== sibling.file && !['main.rs', 'build.rs'].includes(path.posix.basename(root)),
  );
  return alternatives ? null : sibling;
}

/** An inferred binary-to-library use needs one viable crate even when the item names coincide. */
export function rustAmbiguousLayoutCrate(
  head: string,
  file: string,
  module: string,
  absolute: boolean,
  workspace: ImportResolutionWorkspace,
): boolean {
  const config = workspace.resolutionConfig;
  if (!(config instanceof RustLayoutCrateName) || head !== config.name) return false;
  const tree = treeFor(workspace);
  const viewers = tree.locations.get(keyOf(file, module)) ?? [];
  return viewers.some(
    (at) => (absolute || !at.children.has(head)) && siblingLibrary(tree, at, head, config) === null,
  );
}

function externalRoots(
  tree: Tree,
  viewer: Module,
  head: string,
  config: unknown,
): readonly Module[] {
  const roots = rustCargoExternalRoots(config, viewer.root, head);
  if (roots !== undefined) return [...roots].flatMap((root) => tree.roots.get(root) ?? []);
  // A package's root directory supplies its conventional library name when the
  // binary and library share src/. Unknown dependency names have no such receipt.
  const sibling = siblingLibrary(tree, viewer, head, config);
  if (sibling !== undefined) return sibling === null ? [] : [sibling];
  return [...tree.roots.values()].filter(
    (root) => root.file === `${head}/src/lib.rs` || root.file.endsWith(`/${head}/src/lib.rs`),
  );
}

function importStarts(
  viewer: Module,
  head: string,
  absolute: boolean,
  workspace: ImportResolutionWorkspace,
  tree: Tree,
): readonly Module[] {
  const root = tree.roots.get(viewer.root)!;
  if (head === 'crate' || head === '$crate') return [root];
  if (head === 'self' || head === 'super') return step([viewer], [head]);
  const edition = rustUsesRelativeImportPaths(workspace.resolutionConfig, viewer.file);
  const external = externalRoots(tree, viewer, head, workspace.resolutionConfig);
  if (absolute) return external;
  const local = viewer.children.get(head) ?? [];
  if (edition === false) return root.children.get(head) ?? external;
  if (edition === null) return [...local, ...(root.children.get(head) ?? []), ...external];
  return local.length > 0 ? local : external;
}

/** Undefined leaves a head outside the proven tree to the normal path resolver. */
export function rustModuleLocations(
  file: string,
  module: string,
  segments: readonly string[],
  absolute: boolean,
  workspace: ImportResolutionWorkspace,
): readonly Module[] | undefined {
  const tree = treeFor(workspace);
  const viewers = tree.locations.get(keyOf(file, module));
  const [head, ...tail] = segments;
  if (viewers === undefined || head === undefined) return undefined;
  const starts = viewers.flatMap((viewer) => importStarts(viewer, head, absolute, workspace, tree));
  return starts.length === 0 ? undefined : step(starts, tail);
}

/** On a failed import, distinguish a declared but unavailable module from
 * an unknown name that may still be resolved by the layout fallback. */
export function rustMissingModule(
  file: string,
  module: string,
  segments: readonly string[],
  absolute: boolean,
  workspace: ImportResolutionWorkspace,
): boolean {
  const [head, ...tail] = segments;
  if (head === undefined) return false;
  const tree = treeFor(workspace);
  const viewers = tree.locations.get(keyOf(file, module));
  if (!viewers) return false;
  let at: readonly Module[] = viewers.flatMap((viewer) =>
    importStarts(viewer, head, absolute, workspace, tree),
  );
  if (!at.length)
    return !absolute && viewers.some((viewer) => viewer.children.get(head)?.length === 0);
  for (const segment of tail) {
    if (at.some((parent) => parent.children.get(segment)?.length === 0)) return true;
    at = step(at, [segment]);
    if (!at.length) break;
  }
  return false;
}

function descendant(node: Module, ancestor: Module): boolean {
  for (let at: Module | undefined = node; at; at = at.parent) if (at === ancestor) return true;
  return false;
}

function boundary(tree: Tree, module: Module, restriction: readonly string[]): readonly Module[] {
  return restriction[0] === 'crate'
    ? step([tree.roots.get(module.root)!], restriction.slice(1))
    : step([module], restriction);
}

/** A repeated boundary in a diamond has identical reach wherever it was written. */
export function rustImportRestrictionKey(
  restriction: string,
  file: string,
  workspace: ImportResolutionWorkspace,
): string | undefined {
  const tree = treeFor(workspace);
  const declarations = tree.locations.get(keyOf(file, ''));
  if (!declarations) return undefined;
  const parts = restriction.split('::').map(canonicalRustIdent);
  const targets = new Set(declarations.flatMap((at) => boundary(tree, at, parts)));
  if (targets.size !== 1) return undefined;
  const node = targets.values().next().value!;
  const names: string[] = [];
  for (let at: Module | undefined = node; at?.parent; at = at.parent) names.push(at.segment!);
  names.reverse();
  return JSON.stringify([node.root, ...names]);
}

function selectedDeclaration(
  viewer: Module,
  source: ParsedImport,
  declarations: readonly Module[],
  workspace: ImportResolutionWorkspace,
  tree: Tree,
): readonly Module[] {
  const segments = source.targetRaw.split('::').filter(Boolean).map(canonicalRustIdent);
  if (source.kind !== 'wildcard') segments.pop();
  const [head, ...tail] = segments;
  const starts = head
    ? importStarts(viewer, head, source.targetRaw.startsWith('::'), workspace, tree)
    : [];
  if (starts.length > 0 && !starts.some((at) => at.root === viewer.root)) return [];
  const reached = new Set(
    step(starts, tail).map((location) => {
      let at = location;
      while (at.module !== '' && at.parent) at = at.parent;
      return at;
    }),
  );
  const exact = declarations.filter((at) => reached.has(at));
  return exact.length > 0 ? exact : declarations;
}

/** Admission in a logical crate tree. An import through a dependency path
 * refers to the dependency's target even when it compiles a shared source. */
export function rustLogicalVisibility(
  restriction: string,
  declaringFile: string,
  file: string,
  inline: string,
  source: ParsedImport | undefined,
  workspace: ImportResolutionWorkspace,
): boolean | undefined {
  const tree = treeFor(workspace);
  const viewers = tree.locations.get(keyOf(file, inline));
  const declaring = tree.locations.get(keyOf(declaringFile, ''));
  if (viewers === undefined || declaring === undefined) return tree.complete ? undefined : false;
  const path = restriction.split('::').map(canonicalRustIdent);
  return viewers.every((viewer) => {
    const sameCrate = declaring.filter((at) => at.root === viewer.root);
    const owners = source
      ? selectedDeclaration(viewer, source, sameCrate, workspace, tree)
      : sameCrate;
    return (
      owners.length > 0 &&
      owners.every((at) => boundary(tree, at, path).some((owner) => descendant(viewer, owner)))
    );
  });
}
