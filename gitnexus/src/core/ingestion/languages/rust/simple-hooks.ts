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
// shape it has, so a struct claims both, and a braced one may refuse a homonym
// fn another glob supplies: an edge lost, never a wrong one.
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
): readonly string[] {
  if (!rustVisibilityAdmits(def, importingFile)) return INVISIBLE;
  if (def.type === 'Struct') return TYPE_AND_VALUE;
  if (RUST_TYPE_NAMESPACE.has(def.type)) return TYPE;
  return def.type === 'Macro' ? MACRO : VALUE;
}

/**
 * Is `file` inside the module `def`'s visibility reaches
 * (`SymbolDefinition.restrictedVisibility`), by the file layout? A `mod.rs`,
 * `lib.rs`, `main.rs` or `build.rs` holds its directory's modules, `a.rs`
 * those under `a/`, and a crate root at the repository root every file. The
 * declaring file itself is inside, inline modules included. `#[path]` and a
 * crate root elsewhere read as outside.
 */
function rustVisibilityAdmits(def: SymbolDefinition, file: string): boolean {
  const restriction = def.restrictedVisibility;
  if (restriction === undefined || file === def.filePath) return true;
  const [head, ...rest] = restriction.split('::');
  let dir = head === 'crate' ? rustCrateDir(def.filePath) : rustModuleDir(def.filePath);
  for (const segment of head === 'crate' ? rest : [head!, ...rest]) {
    if (segment === 'super') dir = dir.slice(0, dir.lastIndexOf('/', dir.length - 2) + 1);
    else if (segment !== 'self') dir += `${segment}/`;
  }
  return file.startsWith(dir) || (dir !== '' && file === `${dir.slice(0, -1)}.rs`);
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
