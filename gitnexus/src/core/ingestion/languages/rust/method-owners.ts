import type { ParsedFile } from 'gitnexus-shared';
import {
  isClassLike,
  populateClassOwnedMembers,
  tagNamespacePrefixes,
} from '../../scope-resolution/scope/walkers.js';
import { rustFilesKnownToShareTarget } from './cargo-targets.js';
import { resolveRustImportTarget } from './import-target.js';
import { withoutTypeArguments } from './simple-hooks.js';

/**
 * Populate `ownerId` on Rust method defs.
 *
 * Rust methods are declared inside `impl TypeName { ... }` blocks, not
 * directly inside struct bodies. The tree-sitter query creates Class scopes
 * for impl blocks, and the generic `populateClassOwnedMembers` handles methods
 * that are structurally nested inside those Class scopes. But we also need to
 * bridge the impl block's methods to the actual struct def, since the impl
 * block is semantically "owned by" the struct.
 *
 * Strategy:
 * 1. Run the generic `populateClassOwnedMembers` (handles property fields in
 *    structs and methods in impl blocks).
 * 2. For each method in an impl block's Class scope whose ownerId points to
 *    the impl block, re-point ownerId to the struct def (if found in the
 *    same module).
 */
export function populateRustOwners(parsed: ParsedFile): void {
  populateClassOwnedMembers(parsed);
  populateRustImplOwners(parsed);
  // #2730: tag defs declared inside `mod` blocks with their enclosing module
  // path (`inner`, `a.b`) on the `namespacePrefix` sidecar. Rust modules are
  // Namespace scopes owning a Namespace def (see the `mod_item` capture), so
  // the shared C++-era pass applies unchanged. Qualified call resolution reads
  // this to tell `inner::dispatch` apart from a same-named crate-root `fn`.
  // Rust `qualifiedName`s never encode the enclosing module, so the shared
  // "already namespaced" guard must be off: with it on, `mod a { pub fn a() }`
  // matched by coincidence and the member was left looking like it belonged to
  // the parent module (#2741 review).
  tagNamespacePrefixes(parsed, { qualifiedNamesCarryNamespace: false });
}

const IMPL_TARGET_TYPES: ReadonlySet<string> = new Set(['Struct', 'Enum', 'Union']);

/**
 * Attach methods of an `impl T` block to a `T` declared in another file.
 *
 * {@link populateRustImplOwners} only sees one file, so `impl ParsedMenu { … }`
 * in `key_spec.rs` for a struct in `reedline.rs` left its methods ownerless,
 * and a receiver typed `ParsedMenu` then found the same-named FIELD instead of
 * the method. rustc requires an inherent impl to sit in the crate that declares
 * the type (E0116), so a type is accepted only on positive evidence that it
 * shares a Cargo target with the impl, and only when it is the crate's sole
 * module-level struct, enum or union of that name. No metadata: no change.
 */
export function populateRustWorkspaceOwners(
  parsedFiles: readonly ParsedFile[],
  ctx: { readonly resolutionConfig?: unknown },
): void {
  const typesByName = new Map<string, WorkspaceType[]>();
  for (const parsed of parsedFiles) {
    for (const scope of parsed.scopes) {
      if (scope.kind === 'Module' || scope.kind === 'Namespace')
        addModuleLevelTypes(scope, parsed.filePath, typesByName);
    }
  }
  const context: OwnerContext = {
    config: ctx.resolutionConfig,
    parsedFiles,
    allFilePaths: new Set(parsedFiles.map((parsed) => parsed.filePath)),
  };
  for (const parsed of parsedFiles) {
    for (const scope of parsed.scopes) {
      if (scope.kind === 'Function') attachWorkspaceOwner(scope, parsed, typesByName, context);
    }
  }
}

interface OwnerContext {
  readonly config: unknown;
  readonly parsedFiles: readonly ParsedFile[];
  readonly allFilePaths: ReadonlySet<string>;
}

interface WorkspaceType {
  readonly nodeId: string;
  readonly file: string;
}

type RustScope = ParsedFile['scopes'][number];

/** A module scope's own structs, enums and unions, by simple name. */
function addModuleLevelTypes(
  scope: RustScope,
  file: string,
  typesByName: Map<string, WorkspaceType[]>,
): void {
  for (const [name, bindings] of scope.bindings) {
    for (const binding of bindings) {
      if (binding.origin !== 'local' || !IMPL_TARGET_TYPES.has(binding.def.type)) continue;
      const entries = typesByName.get(name) ?? [];
      entries.push({ nodeId: binding.def.nodeId, file });
      typesByName.set(name, entries);
    }
  }
}

/** Gives a method scope's ownerless methods the one workspace type its impl names. */
function attachWorkspaceOwner(
  scope: RustScope,
  parsed: ParsedFile,
  typesByName: ReadonlyMap<string, readonly WorkspaceType[]>,
  context: OwnerContext,
): void {
  const methods = scope.ownedDefs.filter((d) => d.type === 'Method' && d.ownerId === undefined);
  const path = methods.length === 0 ? [] : implTypePath(scope);
  const name = path.at(-1);
  if (!name || !mayNameWorkspaceType(path, parsed, context)) return;
  const owners = new Set(
    (typesByName.get(name) ?? [])
      .filter((type) => rustFilesKnownToShareTarget(context.config, parsed.filePath, type.file))
      .map((type) => type.nodeId),
  );
  if (owners.size !== 1) return;
  const [ownerId] = owners;
  for (const def of methods) (def as { ownerId?: string }).ownerId = ownerId;
}

/** The path of a method scope's `self` receiver type (`a::Foo<T>` → `a`, `Foo`). */
function implTypePath(scope: RustScope): readonly string[] {
  const binding = [...scope.typeBindings.values()].find((tb) => tb.source === 'self');
  // `rawName` keeps only the last segment; the written path says whose type it is.
  const receiver = binding?.declaredSpelling ?? binding?.rawName;
  if (receiver === undefined) return [];
  return withoutTypeArguments(receiver)
    .split('::')
    .map((segment) => segment.trim())
    .filter(Boolean);
}

/**
 * Can an impl's receiver path name a type of this workspace? A trait impl may
 * target a foreign type (`impl Local for std::time::Duration`), and a
 * same-named local type must not collect its methods. A path's head is in
 * scope as `crate`/`self`/`super`, a module declared in the file, a `use`, or
 * else an extern crate; a bare name is local unless a `use` brings it in. A
 * `use` that resolves to no workspace file names a foreign item.
 */
function mayNameWorkspaceType(
  path: readonly string[],
  parsed: ParsedFile,
  context: OwnerContext,
): boolean {
  const head = path[0]!;
  if (path.length > 1 && ['crate', 'self', 'super', '$crate'].includes(head)) return true;
  const uses = parsed.parsedImports.filter(
    (imported) =>
      imported.kind !== 'wildcard' && 'localName' in imported && imported.localName === head,
  );
  if (uses.length > 0) {
    return uses.some(
      (imported) =>
        resolveRustImportTarget(
          imported.targetRaw ?? '',
          parsed.filePath,
          context.allFilePaths,
          context.config,
          { parsedFiles: context.parsedFiles, parsedImport: imported },
        ) !== null,
    );
  }
  if (path.length === 1) return true;
  return parsed.localDefs.some(
    (def) => def.type === 'Namespace' && def.qualifiedName?.split('.').pop() === head,
  );
}

function populateRustImplOwners(parsed: ParsedFile): void {
  // Build a map of struct name → def nodeId from all scopes.
  const structByName = new Map<string, string>();
  for (const scope of parsed.scopes) {
    for (const def of scope.ownedDefs) {
      if (isClassLike(def.type) && def.qualifiedName) {
        structByName.set(def.qualifiedName, def.nodeId);
      }
    }
  }
  if (structByName.size === 0) return;

  const structBySuffix = new Map<string, string>();
  for (const [qname, nodeId] of structByName) {
    const dot = qname.lastIndexOf('.');
    const suffix = dot !== -1 ? qname.slice(dot + 1) : qname;
    structBySuffix.set(suffix, nodeId);
  }

  for (const scope of parsed.scopes) {
    if (scope.kind !== 'Function') continue;
    const methodDefs = scope.ownedDefs.filter(
      (d) => d.type === 'Method' && d.ownerId === undefined,
    );
    if (methodDefs.length === 0) continue;

    let receiverType: string | undefined;
    for (const [, tb] of scope.typeBindings) {
      if (tb.source === 'self') {
        receiverType = tb.rawName;
        break;
      }
    }
    if (receiverType === undefined) continue;

    const ownerId = structByName.get(receiverType) ?? structBySuffix.get(receiverType);
    if (ownerId !== undefined) {
      for (const def of methodDefs) {
        (def as { ownerId?: string }).ownerId = ownerId;
      }
    }
  }
}
