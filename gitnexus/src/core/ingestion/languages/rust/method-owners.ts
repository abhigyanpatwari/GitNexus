import type { ParsedFile, ParsedImport } from 'gitnexus-shared';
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
 * shares a Cargo target with the impl, and only when it is the one module-level
 * struct, enum or union of that name the receiver path can resolve to
 * (`receiverType`). No metadata: no change.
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
  if (path.length === 0) return;
  const receiver = receiverType(path, parsed, typesByName, context);
  if (receiver === null) return;
  const owners = new Set(
    (typesByName.get(receiver.name) ?? [])
      .filter((type) => receiver.files === undefined || receiver.files.has(type.file))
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

/** A receiver type's declared name and the files that may declare it. */
interface ReceiverType {
  readonly name: string;
  /** Undefined when the path alone cannot tell: any same-target type of the name. */
  readonly files: ReadonlySet<string> | undefined;
}

/**
 * The type an impl's receiver path names, as far as the workspace shows; null
 * when it names none here. A trait impl may target a foreign type (`impl Local
 * for std::time::Duration`, `use dep::Thing`), and a same-named local type
 * must not collect its methods. A `crate`/`self`/`super` path, or one whose
 * head a `use` brings in, resolves like a `use` of the whole path, through the
 * named re-exports on the way; the type must be declared in a file it reaches.
 * A bare name no `use` brings in, or a path through a module the file
 * declares, may be any same-target type of the name.
 */
function receiverType(
  path: readonly string[],
  parsed: ParsedFile,
  typesByName: ReadonlyMap<string, readonly WorkspaceType[]>,
  context: OwnerContext,
): ReceiverType | null {
  const head = path[0]!;
  const name = path.at(-1)!;
  const declaring = (written: string, imported?: ParsedImport): ReceiverType => {
    const typeName =
      imported !== undefined && 'importedName' in imported ? imported.importedName : name;
    const files = declaringFiles(
      resolveReceiverPath(written, parsed.filePath, context, imported),
      typeName,
      typesByName,
      context,
    );
    return { name: typeName, files };
  };
  if (path.length > 1 && ['crate', 'self', 'super'].includes(head)) {
    return declaring(path.join('::'));
  }
  const uses = parsed.parsedImports.filter(
    (imported) =>
      imported.kind !== 'wildcard' && 'localName' in imported && imported.localName === head,
  );
  if (uses.length === 1) {
    const [use] = uses;
    return path.length === 1
      ? declaring(use!.targetRaw ?? '', use)
      : declaring([use!.targetRaw ?? '', ...path.slice(1)].join('::'));
  }
  if (uses.length > 1) return null;
  // A bare name no `use` brings in (this file's own type was attached already).
  if (path.length === 1) return { name, files: undefined };
  const localModule = parsed.localDefs.some(
    (def) => def.type === 'Namespace' && def.qualifiedName?.split('.').pop() === head,
  );
  // Otherwise the head is an extern crate.
  return localModule ? { name, files: undefined } : null;
}

/** The files a `use`-style path resolves to from `fromFile`. */
function resolveReceiverPath(
  written: string,
  fromFile: string,
  context: OwnerContext,
  imported?: ParsedImport,
): readonly string[] {
  if (written === '') return [];
  const name = written.split('::').pop()!;
  const target = resolveRustImportTarget(written, fromFile, context.allFilePaths, context.config, {
    parsedFiles: context.parsedFiles,
    // Resolved as the named `use` of the whole path, so Cargo's module tree
    // and `#[path]` apply.
    parsedImport: imported ?? {
      kind: 'named',
      localName: name,
      importedName: name,
      targetRaw: written,
    },
  });
  if (target === null) return [];
  return typeof target === 'string' ? [target] : target;
}

const MAX_REEXPORT_HOPS = 8;

/**
 * Of `files`, those declaring a module-level type `name`, following the named
 * `pub use` re-exports of `name` in the others. Globs are not followed: a type
 * only a glob republishes gets no owner.
 */
function declaringFiles(
  files: readonly string[],
  name: string,
  typesByName: ReadonlyMap<string, readonly WorkspaceType[]>,
  context: OwnerContext,
): ReadonlySet<string> {
  const declared = new Set((typesByName.get(name) ?? []).map((type) => type.file));
  const found = new Set<string>();
  const seen = new Set<string>();
  let frontier = [...files];
  for (let hop = 0; hop <= MAX_REEXPORT_HOPS && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const file of frontier) {
      if (seen.has(file)) continue;
      seen.add(file);
      if (declared.has(file)) {
        found.add(file);
        continue;
      }
      next.push(...reexportTargets(file, name, context));
    }
    frontier = next;
  }
  return found;
}

/** The files `file`'s named `pub use` re-exports of `name` resolve to. */
function reexportTargets(file: string, name: string, context: OwnerContext): readonly string[] {
  const parsed = context.parsedFiles.find((candidate) => candidate.filePath === file);
  return (parsed?.parsedImports ?? []).flatMap((reexport) =>
    reexport.kind === 'reexport' && reexport.localName === name
      ? resolveReceiverPath(reexport.targetRaw, file, context, reexport)
      : [],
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
