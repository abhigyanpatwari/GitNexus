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
  'Struct',
  'Enum',
  'Trait',
  'TypeAlias',
]);

/**
 * Rust's namespace for an item's name: a `mod x` or `struct X` (types), a
 * `fn x` or `const X` (values) and a `macro_rules! x` (macros) of one name
 * coexist, so two globs supplying them do not collide. A unit or tuple struct
 * also names a value; its def does not say which shape it has, so it counts
 * as a type only.
 */
export function rustNamespaceOf(def: SymbolDefinition): string {
  if (RUST_TYPE_NAMESPACE.has(def.type)) return 'type';
  return def.type === 'Macro' ? 'macro' : 'value';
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
