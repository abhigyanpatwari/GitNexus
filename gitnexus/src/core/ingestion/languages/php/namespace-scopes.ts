/**
 * PHP file namespace blocks and scoped `use` imports.
 *
 * Each braced or statement-form namespace gets its own class/function import
 * maps — a file-wide alias table is wrong for PHP. Shared by view-render and
 * ORM fact extraction.
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { normalizeQualifiedName } from '../../utils/qualified-name.js';
import { splitNamespaceUseDeclaration } from './import-decomposer.js';
import { asciiLowerCase } from './qualified-function.js';

/** Fold ASCII letters only — PHP identifiers are case-sensitive outside ASCII. */
export const normalizePhpIdent = asciiLowerCase;

/** A name in dot-joined ASCII-folded form (`\App\Models\User` → `app.models.user`). */
export const normalizePhpFqn = (text: string): string =>
  normalizePhpIdent(normalizeQualifiedName(text));

export interface ScopedImport {
  fqn: string;
  /** Byte offset after the `use` declaration; earlier references do not see this alias. */
  declaredEnd: number;
}

export interface NamespaceScope {
  start: number;
  end: number;
  /** Namespace as written (`App\Http`), empty string for global block. */
  name: string;
  /** Local class alias (lowercase) → imported class + declaration end offset. */
  classes: Map<string, ScopedImport>;
  /** Local function alias (lowercase) → imported function + declaration end offset. */
  functions: Map<string, ScopedImport>;
  declaredFunctions: Set<string>;
}

export const newNamespaceScope = (start: number, end: number, name: string): NamespaceScope => ({
  start,
  end,
  name,
  classes: new Map(),
  functions: new Map(),
  declaredFunctions: new Set(),
});

const NON_DESCEND_STATEMENT_TYPES = new Set([
  'class_declaration',
  'interface_declaration',
  'trait_declaration',
  'enum_declaration',
  'anonymous_class',
  'function_definition',
  'method_declaration',
  'anonymous_function',
  'arrow_function',
  'namespace_definition',
  'namespace_use_declaration',
]);

const recordStatement = (scope: NamespaceScope, statement: SyntaxNode): void => {
  const stack: SyntaxNode[] = [statement];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.type === 'function_definition') {
      const name = node.childForFieldName('name')?.text;
      if (name) scope.declaredFunctions.add(normalizePhpIdent(name));
      continue;
    }
    if (node.type === 'namespace_use_declaration') {
      if (node === statement) {
        for (const match of splitNamespaceUseDeclaration(node)) {
          const source = match['@import.source']?.text;
          const local = match['@import.alias']?.text ?? match['@import.name']?.text;
          if (!source || !local) continue;
          const symbolKind = match['@import.symbol-kind']?.text;
          if (symbolKind === 'const') continue;
          const target = symbolKind === 'function' ? scope.functions : scope.classes;
          target.set(normalizePhpIdent(local), {
            fqn: normalizePhpFqn(source),
            declaredEnd: node.endIndex,
          });
        }
      }
      continue;
    }
    if (NON_DESCEND_STATEMENT_TYPES.has(node.type)) continue;
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push(child);
    }
  }
};

/** Namespace blocks in source order (global prefix, then each `namespace` body). */
export function namespaceScopes(root: SyntaxNode): NamespaceScope[] {
  const scopes: NamespaceScope[] = [];
  let current = newNamespaceScope(root.startIndex, root.endIndex, '');
  scopes.push(current);
  for (const statement of root.namedChildren) {
    if (statement.type !== 'namespace_definition') {
      recordStatement(current, statement);
      continue;
    }
    const name = statement.childForFieldName('name')?.text.trim() ?? '';
    const body = statement.childForFieldName('body');
    if (body) {
      const block = newNamespaceScope(body.startIndex, body.endIndex, name);
      for (const inner of body.namedChildren) recordStatement(block, inner);
      scopes.push(block);
    } else {
      current.end = statement.startIndex;
      current = newNamespaceScope(statement.endIndex, root.endIndex, name);
      scopes.push(current);
    }
  }
  return scopes;
}

/** Innermost namespace block containing `node`. */
export function scopeAt(scopes: readonly NamespaceScope[], node: SyntaxNode): NamespaceScope {
  let found: NamespaceScope | undefined;
  for (const scope of scopes) {
    if (node.startIndex < scope.start || node.startIndex >= scope.end) continue;
    if (found === undefined || scope.end - scope.start < found.end - found.start) found = scope;
  }
  return found ?? scopes[0];
}

/** Look up a `use` alias visible at `refStartIndex` (declared earlier in the block). */
export function scopedImportTarget(
  imports: ReadonlyMap<string, ScopedImport>,
  localName: string,
  refStartIndex: number,
): string | undefined {
  const entry = imports.get(localName);
  return entry !== undefined && refStartIndex >= entry.declaredEnd ? entry.fqn : undefined;
}

/**
 * Resolve a class reference the way PHP does within one namespace block:
 * leading `\` is absolute; `namespace\...` targets the current namespace
 * (bypassing `use` aliases); short/qualified names go through `use` then namespace.
 */
export function resolvePhpClassRef(ref: SyntaxNode, scope: NamespaceScope): string | null {
  const raw = ref.text.trim();
  if (raw.startsWith('\\')) return normalizePhpFqn(raw.slice(1));
  const written = normalizePhpFqn(raw);
  if (written === 'namespace' || written.startsWith('namespace.')) {
    const rest = written === 'namespace' ? '' : written.slice('namespace.'.length);
    if (!rest) return null;
    const ns = scope.name !== '' ? normalizePhpFqn(scope.name) : '';
    return ns !== '' ? `${ns}.${rest}` : rest;
  }
  const segments = written.split('.');
  const first = segments[0];
  const imported = scopedImportTarget(scope.classes, first, ref.startIndex);
  if (imported !== undefined) {
    return segments.length === 1 ? imported : [imported, ...segments.slice(1)].join('.');
  }
  if (scope.name !== '') {
    return segments.length === 1
      ? normalizePhpFqn(`${scope.name}\\${raw}`)
      : normalizePhpFqn(`${scope.name}\\${raw.replace(/\./g, '\\')}`);
  }
  return written;
}
