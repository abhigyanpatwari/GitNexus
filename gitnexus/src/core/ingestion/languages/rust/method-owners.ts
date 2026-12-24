import type { ParsedFile, ParsedImport, Scope, SymbolDefinition } from 'gitnexus-shared';
import type { ImportResolutionWorkspace } from '../../scope-resolution/contract/scope-resolver.js';
import { rustFilesShareCargoTarget } from './cargo-targets.js';
import { resolveRustImportTarget, rustLayoutCrateRootOf, rustNamedItems } from './import-target.js';
import {
  rustReceiverBinding,
  rustRestrictionAdmits,
  rustWildcardCollisionNamespaces,
} from './simple-hooks.js';
import {
  isClassLike,
  populateClassOwnedMembers,
  tagNamespacePrefixes,
} from '../../scope-resolution/scope/walkers.js';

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

/** Inherent impls may live outside the file declaring their type. Link a
 * written type path (or a named import) before the method registry indexes
 * its owner. An unresolved or competing import leaves the method unowned.
 */
export function populateRustWorkspaceOwners(
  parsedFiles: readonly ParsedFile[],
  { resolutionConfig }: { readonly resolutionConfig?: unknown },
): void {
  const files = new Map(parsedFiles.map((file) => [file.filePath, file]));
  const workspace = { parsedFiles, allFilePaths: new Set(files.keys()), resolutionConfig };
  for (const file of parsedFiles) assignImportedImplOwners(file, files, workspace);
}

function assignImportedImplOwners(
  file: ParsedFile,
  files: ReadonlyMap<string, ParsedFile>,
  workspace: ImportResolutionWorkspace,
): void {
  const owners = new Map<string, SymbolDefinition | undefined>();
  let imported: ReturnType<typeof importedImplPaths> | undefined;
  function ownerOf(spelling: string): SymbolDefinition | undefined {
    if (!owners.has(spelling)) {
      imported ??= importedImplPaths(file);
      const path = spelling.includes('::') ? spelling : imported.get(spelling);
      owners.set(spelling, path ? resolveImplType(path, file, files, workspace) : undefined);
    }
    return owners.get(spelling);
  }
  for (const scope of file.scopes) {
    const receiver = rustReceiverBinding(scope);
    if (!receiver) continue;
    const methods = scope.ownedDefs.filter(
      (def) => def.type === 'Method' && def.ownerId === undefined && !def.namespacePrefix,
    );
    if (!methods.length) continue;
    const owner = ownerOf(receiver.declaredSpelling ?? receiver.rawName);
    if (owner) for (const method of methods) method.ownerId = owner.nodeId;
  }
}

function importedImplPaths(file: ParsedFile): Map<string, string | null> {
  const paths = new Map<string, string | null>();
  for (const imp of file.parsedImports) {
    if (
      !('localName' in imp) ||
      !imp.localName ||
      (imp.declaredAtScope ?? file.moduleScope) !== file.moduleScope
    )
      continue;
    paths.set(imp.localName, paths.has(imp.localName) ? null : imp.targetRaw);
  }
  return paths;
}

/** Qualified type names in signatures follow the same module, Cargo target
 * and visibility rules as the owner of an inherent impl. Cache each spelling
 * in the module that wrote it, including unsuccessful lookups. */
export function rustTypePathLookup(workspace: ImportResolutionWorkspace) {
  let files: Map<string, ParsedFile> | undefined;
  const paths = new Map<string, SymbolDefinition | undefined>();
  return (path: string, from: Scope) => {
    const key = from.id + '\0' + path;
    if (!paths.has(key)) {
      files ??= new Map(workspace.parsedFiles.map((file) => [file.filePath, file]));
      const caller = { filePath: from.filePath, moduleScope: from.id };
      paths.set(key, resolveImplType(path, caller, files, workspace));
    }
    return paths.get(key);
  };
}

function resolveImplType(
  typePath: string,
  caller: Pick<ParsedFile, 'filePath' | 'moduleScope'>,
  files: ReadonlyMap<string, ParsedFile>,
  workspace: ImportResolutionWorkspace,
): SymbolDefinition | undefined {
  const { parsedFiles, allFilePaths, resolutionConfig } = workspace;
  const separator = typePath.lastIndexOf('::');
  if (separator <= 0) return undefined;
  const name = typePath.slice(separator + 2);
  // Ask the normal module resolver exactly which items this path denotes.
  // An inline module must not expose a namesake from its containing file.
  const source: ParsedImport = {
    kind: 'named',
    targetRaw: typePath,
    importedName: name,
    localName: name,
    declaredAtScope: caller.moduleScope,
  };
  const context = { parsedFiles, parsedImport: source };
  const path = resolveRustImportTarget(
    source.targetRaw,
    caller.filePath,
    allFilePaths,
    resolutionConfig,
    context,
  );
  if (typeof path !== 'string') return undefined;
  const shared = rustFilesShareCargoTarget(resolutionConfig, caller.filePath, path);
  if (shared === false) return undefined;
  if (shared === undefined) {
    const root = rustLayoutCrateRootOf(caller.filePath, context, allFilePaths);
    if (root === null || root !== rustLayoutCrateRootOf(path, context, allFilePaths))
      return undefined;
  }
  const file = files.get(path);
  if (!file) return undefined;
  const projected = rustNamedItems(source, path, caller.filePath, workspace);
  const defs =
    projected === undefined
      ? (file.scopes.find((scope) => scope.id === file.moduleScope)?.bindings.get(name) ?? [])
          .filter((entry) => entry.origin === 'local')
          .map((entry) => entry.def)
      : projected
          .filter(
            (item) =>
              (item.namespaces === undefined || item.namespaces.includes('type')) &&
              item.restrictions?.every((rule) =>
                rustRestrictionAdmits(
                  rule.visibility,
                  rule.filePath,
                  caller.filePath,
                  workspace,
                  caller.moduleScope,
                  source,
                ),
              ) !== false,
          )
          .map((item) => item.def);
  const types = defs.filter(
    (def) =>
      isClassLike(def.type) &&
      rustWildcardCollisionNamespaces(def, caller.filePath, workspace).includes('type'),
  );
  return types.length === 1 ? types[0] : undefined;
}
