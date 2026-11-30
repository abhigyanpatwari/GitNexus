import type {
  CaptureMatch,
  ParsedImport,
  Scope,
  ScopeId,
  ScopeTree,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';

const RUST_TYPE_NAMESPACE: ReadonlySet<string> = new Set([
  'Namespace',
  'Enum',
  'Trait',
  'TypeAlias',
]);
const TYPE: readonly string[] = ['type'];
const VALUE: readonly string[] = ['value'];
const MACRO: readonly string[] = ['macro'];
// A unit or tuple struct also names its constructor. The def does not say which
// shape it has, so a struct claims both and a braced one may refuse a homonym.
const TYPE_AND_VALUE: readonly string[] = ['type', 'value'];
const INVISIBLE: readonly string[] = [];

/**
 * The namespaces an item's name occupies for a glob in `importingFile`: a
 * `mod x` (types), a `fn x` (values) and a `macro_rules! x` (macros) of one
 * name coexist, so two globs supplying them do not collide (E0659 needs one
 * namespace). A glob skips an item private to a module the importer is not
 * inside, so such an item claims none and cannot make a name ambiguous.
 */
export function rustWildcardCollisionNamespaces(
  def: SymbolDefinition,
  importingFile: string,
): readonly string[] {
  if (def.isModulePrivate === true && !rustModuleContains(def.filePath, importingFile)) {
    return INVISIBLE;
  }
  if (def.type === 'Struct') return TYPE_AND_VALUE;
  if (RUST_TYPE_NAMESPACE.has(def.type)) return TYPE;
  return def.type === 'Macro' ? MACRO : VALUE;
}

/**
 * Is `file` the module of `moduleFile` or below it, by the file layout? A
 * `mod.rs`, `lib.rs`, `main.rs` or `build.rs` holds its directory's modules;
 * `a.rs` holds those under `a/`. `#[path]` and a crate root elsewhere read as
 * outside, which only lets the other glob of a colliding name bind.
 */
function rustModuleContains(moduleFile: string, file: string): boolean {
  if (file === moduleFile) return true;
  const slash = moduleFile.lastIndexOf('/');
  const base = moduleFile.slice(slash + 1);
  const dir = ['mod.rs', 'lib.rs', 'main.rs', 'build.rs'].includes(base)
    ? moduleFile.slice(0, slash + 1)
    : `${moduleFile.slice(0, -'.rs'.length)}/`;
  return file.startsWith(dir);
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
