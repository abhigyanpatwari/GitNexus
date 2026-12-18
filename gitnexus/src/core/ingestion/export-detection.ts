/**
 * Export Detection
 *
 * Determines whether a symbol (function, class, etc.) is exported/public
 * in its language. This is a pure function — safe for use in worker threads.
 *
 * Used by the language providers during worker parsing (parse-worker.ts) — the
 * sole parse path. (Sequential parsing was removed.)
 */

import { findSiblingChild, type SyntaxNode } from './utils/ast-helpers.js';

/** Handler type: given a node and symbol name, return true if the symbol is exported/public. */
export type ExportChecker = (node: SyntaxNode, name: string) => boolean;

// ============================================================================
// Per-language export checkers
// ============================================================================

/** JS/TS: walk ancestors looking for export_statement or export_specifier. */
export const tsExportChecker: ExportChecker = (node, _name) => {
  let current: SyntaxNode | null = node;
  while (current) {
    const type = current.type;
    if (
      type === 'export_statement' ||
      type === 'export_specifier' ||
      (type === 'lexical_declaration' && current.parent?.type === 'export_statement')
    ) {
      return true;
    }
    // Fallback: check if node text starts with 'export ' for edge cases
    if (current.text?.startsWith('export ')) {
      return true;
    }
    current = current.parent;
  }
  return false;
};

/** Python: public if no leading underscore (convention). */
export const pythonExportChecker: ExportChecker = (_node, name) => !name.startsWith('_');

/** C# declaration node types for sibling modifier scanning. */
const CSHARP_DECL_TYPES = new Set([
  'method_declaration',
  'local_function_statement',
  'constructor_declaration',
  'class_declaration',
  'interface_declaration',
  'struct_declaration',
  'enum_declaration',
  'record_declaration',
  'delegate_declaration',
  'property_declaration',
  'field_declaration',
  'event_declaration',
  'namespace_declaration',
  'file_scoped_namespace_declaration',
]);

/**
 * C#: modifier nodes are SIBLINGS of the name node inside the declaration.
 * Walk up to the declaration node, then scan its direct children.
 */
export const csharpExportChecker: ExportChecker = (node, _name) => {
  let current: SyntaxNode | null = node;
  while (current) {
    if (CSHARP_DECL_TYPES.has(current.type)) {
      for (let i = 0; i < current.childCount; i++) {
        const child = current.child(i);
        if (child?.type === 'modifier' && child.text === 'public') return true;
      }
      return false;
    }
    current = current.parent;
  }
  return false;
};

/** Go: uppercase first letter = exported. */
export const goExportChecker: ExportChecker = (_node, name) => {
  if (name.length === 0) return false;
  const first = name[0];
  return first === first.toUpperCase() && first !== first.toLowerCase();
};

/** Rust declaration node types for sibling visibility_modifier scanning. */
const RUST_DECL_TYPES = new Set([
  'function_item',
  'struct_item',
  'enum_item',
  'trait_item',
  'impl_item',
  'union_item',
  'type_item',
  'const_item',
  'static_item',
  'mod_item',
  'use_declaration',
  'associated_type',
  'function_signature_item',
]);

/**
 * Rust: visibility_modifier is a SIBLING of the name node within the declaration node
 * (function_item, struct_item, etc.), not a parent. Walk up to the declaration node,
 * then scan its direct children.
 */
export const rustExportChecker: ExportChecker = (node, _name) => {
  let current: SyntaxNode | null = node;
  while (current) {
    if (RUST_DECL_TYPES.has(current.type)) {
      for (let i = 0; i < current.childCount; i++) {
        const child = current.child(i);
        if (child?.type === 'visibility_modifier' && child.text?.startsWith('pub')) return true;
      }
      return false;
    }
    current = current.parent;
  }
  return false;
};

/**
 * Kotlin: default visibility is public (unlike Java).
 * visibility_modifier is inside modifiers, a sibling of the name node within the declaration.
 */
export const kotlinExportChecker: ExportChecker = (node, _name) => {
  let current: SyntaxNode | null = node;
  while (current) {
    if (current.parent) {
      const visMod = findSiblingChild(current.parent, 'modifiers', 'visibility_modifier');
      if (visMod) {
        const text = visMod.text;
        if (text === 'private' || text === 'internal' || text === 'protected') return false;
        if (text === 'public') return true;
      }
    }
    current = current.parent;
  }
  // No visibility modifier = public (Kotlin default)
  return true;
};

/**
 * C/C++: functions without 'static' storage class have external linkage by default,
 * making them globally accessible (equivalent to exported). Only functions explicitly
 * marked 'static' are file-scoped (not exported). C++ anonymous namespaces
 * (namespace { ... }) also give internal linkage.
 */
export const cCppExportChecker: ExportChecker = (node, _name) => {
  let cur: SyntaxNode | null = node;
  while (cur) {
    if (cur.type === 'function_definition' || cur.type === 'declaration') {
      // Check for 'static' storage class specifier as a direct child node.
      // This avoids reading the full function text (which can be very large).
      for (let i = 0; i < cur.childCount; i++) {
        const child = cur.child(i);
        if (child?.type === 'storage_class_specifier' && child.text === 'static') return false;
      }
    }
    // C++ anonymous namespace: namespace_definition with no name child = internal linkage
    if (cur.type === 'namespace_definition') {
      const hasName = cur.childForFieldName?.('name');
      if (!hasName) return false;
    }
    cur = cur.parent;
  }
  return true; // Top-level C/C++ functions default to external linkage
};

/** PHP: check for visibility modifier or top-level scope. */
export const phpExportChecker: ExportChecker = (node, _name) => {
  let current: SyntaxNode | null = node;
  while (current) {
    if (
      current.type === 'class_declaration' ||
      current.type === 'interface_declaration' ||
      current.type === 'trait_declaration' ||
      current.type === 'enum_declaration'
    ) {
      return true;
    }
    if (current.type === 'visibility_modifier') {
      return current.text === 'public';
    }
    current = current.parent;
  }
  // Top-level functions are globally accessible
  return true;
};

/**
 * Swift: treat symbols as exported unless explicitly marked private/fileprivate.
 *
 * Swift's default access level is `internal`, which means visible to all files
 * in the same module/target. Since GitNexus indexes at the target level,
 * `internal` symbols should be treated as exported (cross-file visible).
 * Only `private` and `fileprivate` symbols are truly file-scoped.
 */
export const swiftExportChecker: ExportChecker = (node, _name) => {
  let current: SyntaxNode | null = node;
  while (current) {
    if (current.type === 'modifiers' || current.type === 'visibility_modifier') {
      const text = current.text || '';
      // Exclude private(set)/fileprivate(set) — only the setter is restricted,
      // the symbol itself is still readable cross-file.
      if (/\b(private|fileprivate)\b(?!\s*\()/.test(text)) return false;
    }
    current = current.parent;
  }
  // Default (internal), public, and open are all cross-file visible
  return true;
};

/** Ruby: all top-level definitions are public (no export syntax). */
export const rubyExportChecker: ExportChecker = (_node, _name) => true;

/**
 * Lua module exports are structural rather than keyword-based:
 *   - `function foo()` and global assignments are global and therefore visible across files;
 *   - `local function foo()` and `local Foo = ...` are private unless the module returns
 *     them directly (`return foo`, `return (foo)`) or exposes them through a returned table
 *     (`return { foo = foo }`, `return { foo = (foo) }`).
 *
 * The query passes the captured identifier node, not the declaration node, so
 * the declaration must be recovered through the parent chain. Only direct
 * module-level returns are considered; a return nested in another function
 * does not make a nested local part of the module API.
 */
export const luaExportChecker: ExportChecker = (node, name) => {
  let current: SyntaxNode | null = node;
  let declaration: SyntaxNode | null = null;
  while (current !== null) {
    if (
      current.type === 'local_function_definition_statement' ||
      current.type === 'local_variable_declaration'
    ) {
      declaration = current;
      break;
    }
    if (current.type === 'function_definition_statement') {
      const fnName = current.childForFieldName('name');
      const table = fnName?.type === 'variable' ? fnName.childForFieldName('table') : null;
      if (table?.type === 'identifier') {
        const root = findLuaRoot(current);
        const ownerDecl = findLuaLocalBinding(current, table.text);
        if (ownerDecl !== null) {
          return ownerDecl.parent === root && luaModuleReturnExposesName(root, table.text);
        }
      }
      return true;
    }
    if (current.type === 'variable_assignment') {
      return true;
    }
    current = current.parent;
  }

  if (declaration === null) return true;

  const root = findLuaRoot(declaration);
  if (declaration.parent !== root) return false;
  return luaModuleReturnExposesName(root, name);
};

function findLuaRoot(node: SyntaxNode): SyntaxNode {
  let root = node;
  while (root.parent !== null) root = root.parent;
  return root;
}

/** Find the innermost enclosing `local_variable_declaration` that binds `name`. */
function findLuaLocalBinding(from: SyntaxNode, name: string): SyntaxNode | null {
  let scope: SyntaxNode | null = from.parent;
  while (scope !== null) {
    for (const stmt of scope.namedChildren ?? []) {
      if (stmt.type !== 'local_variable_declaration') continue;
      if (stmt.startIndex > from.startIndex) break;
      const vars = stmt.namedChildren?.find((c) => c.type === 'variable_list')?.namedChildren ?? [];
      if (vars.some((v) => v.childForFieldName('name')?.text === name)) return stmt;
    }
    scope = scope.parent;
  }
  return null;
}

function unwrapLuaParenthesized(node: SyntaxNode | null | undefined): SyntaxNode | null {
  let current: SyntaxNode | null = node ?? null;
  while (current?.type === 'parenthesized_expression') {
    current = current.namedChildren?.[0] ?? null;
  }
  return current;
}

const LUA_FUNCTION_NODE_TYPES = new Set([
  'function_definition_statement',
  'local_function_definition_statement',
  'function_definition',
]);

function collectLuaModuleReturns(root: SyntaxNode): SyntaxNode[] {
  const returns: SyntaxNode[] = [];
  const visit = (node: SyntaxNode): void => {
    for (const child of node.namedChildren ?? []) {
      if (LUA_FUNCTION_NODE_TYPES.has(child.type)) continue;
      if (child.type === 'return_statement') {
        returns.push(child);
        continue;
      }
      visit(child);
    }
  };
  visit(root);
  return returns;
}

function luaModuleReturnExposesName(root: SyntaxNode, name: string): boolean {
  for (const statement of collectLuaModuleReturns(root)) {
    const expressionList = statement.namedChildren?.find(
      (child) => child.type === 'expression_list',
    );
    const expression = unwrapLuaParenthesized(expressionList?.namedChildren?.[0]);
    if (expression === null) continue;

    const directName = expression.childForFieldName('name');
    if (directName?.type === 'identifier' && directName.text === name) return true;

    if (expression.type !== 'table') continue;
    const fields = expression.namedChildren?.find((child) => child.type === 'field_list');
    for (const field of fields?.namedChildren ?? []) {
      if (field.type !== 'field') continue;
      const value = unwrapLuaParenthesized(field.childForFieldName('value'));
      const valueName = value?.childForFieldName('name');
      if (valueName?.type === 'identifier' && valueName.text === name) return true;
    }
  }
  return false;
}
/** Dart: public if no leading underscore (convention, same as Python). */
export const dartExportChecker: ExportChecker = (_node, name) => !name.startsWith('_');

/** Zig declaration node types whose `pub` / `export` keyword child marks the symbol public. */
const ZIG_DECL_TYPES = new Set(['function_declaration', 'variable_declaration']);

/**
 * Zig: walk to the enclosing decl, scan its direct children for an unnamed `pub`
 * or `export` keyword token (tree-sitter-zig models both as anonymous keyword
 * children of function_declaration / variable_declaration). Two different
 * facts share this one flag, on purpose:
 *   - `pub` is Zig-module visibility — reachable from another `.zig` file
 *     through `@import`;
 *   - `export` is C-ABI linkage (`export fn add(...)`) — the symbol lands in
 *     the object file for FFI callers, and it never carries `pub`.
 * `isExported` means "visible outside this compilation unit" graph-wide (C uses
 * external linkage for the same flag), so both qualify. The `visibility`
 * property is the Zig-only fact and is `pub`-only — see `hasZigPubKeyword`:
 * an `export fn` without `pub` is public to C and PRIVATE to other Zig files.
 * Container fields (struct/enum variants) are public if their enclosing
 * variable_declaration is public.
 *
 * The walk stops at the FIRST declaration it reaches: a `fn` inside
 * `pub const T = struct { … }` carries its own `pub` (or not), independent of
 * the container's. Continuing up to the wrapper marked every private method of
 * a public container as exported.
 */
export const zigExportChecker: ExportChecker = (node, _name) => {
  let current: SyntaxNode | null = node;
  while (current) {
    if (ZIG_DECL_TYPES.has(current.type)) return hasZigVisibilityKeyword(current);
    current = current.parent;
  }
  return false;
};

/**
 * Does this Zig declaration carry a `pub` or `export` keyword child? Feeds
 * `isExported` (visible outside the compilation unit — to Zig importers OR to
 * C callers).
 */
export function hasZigVisibilityKeyword(declNode: SyntaxNode): boolean {
  for (let i = 0; i < declNode.childCount; i++) {
    const child = declNode.child(i);
    if (child?.type === 'pub' || child?.type === 'export') return true;
  }
  return false;
}

/**
 * Does this Zig declaration carry a `pub` keyword child? Feeds `visibility`,
 * the Zig-module fact: per the language reference, only `pub` declarations are
 * accessible from another file via `@import`; `export` alone gives C linkage
 * and leaves the declaration private to Zig code. So `export fn c_add` reports
 * `isExported: true` (FFI surface) with `visibility: 'private'` (Zig surface)
 * — two facts, two properties, deliberately not one.
 */
export function hasZigPubKeyword(declNode: SyntaxNode): boolean {
  for (let i = 0; i < declNode.childCount; i++) {
    if (declNode.child(i)?.type === 'pub') return true;
  }
  return false;
}
