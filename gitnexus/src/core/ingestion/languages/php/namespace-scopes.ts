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

/** A name in dot-joined lowercase form (`\App\Models\User` → `app.models.user`). */
export const normalizePhpFqn = (text: string): string => normalizeQualifiedName(text).toLowerCase();

export interface NamespaceScope {
  start: number;
  end: number;
  /** Namespace as written (`App\Http`), empty string for global block. */
  name: string;
  /** Local class alias (lowercase) → imported class (normalized lowercase dots). */
  classes: Map<string, string>;
  /** Local function alias (lowercase) → imported function (normalized). */
  functions: Map<string, string>;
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

const recordStatement = (scope: NamespaceScope, statement: SyntaxNode): void => {
  if (statement.type === 'function_definition') {
    const name = statement.childForFieldName('name')?.text;
    if (name) scope.declaredFunctions.add(name.toLowerCase());
    return;
  }
  if (statement.type !== 'namespace_use_declaration') return;
  for (const match of splitNamespaceUseDeclaration(statement)) {
    const source = match['@import.source']?.text;
    const local = match['@import.alias']?.text ?? match['@import.name']?.text;
    if (!source || !local) continue;
    const symbolKind = match['@import.symbol-kind']?.text;
    if (symbolKind === 'const') continue;
    const target = symbolKind === 'function' ? scope.functions : scope.classes;
    target.set(local.toLowerCase(), normalizePhpFqn(source));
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

export function scopeIndexAt(scopes: readonly NamespaceScope[], node: SyntaxNode): number {
  const scope = scopeAt(scopes, node);
  const idx = scopes.indexOf(scope);
  return idx >= 0 ? idx : 0;
}

/**
 * Resolve a class reference the way PHP does within one namespace block:
 * leading `\` is absolute; short/qualified names go through `use` then namespace.
 */
export function resolvePhpClassRef(ref: SyntaxNode, scope: NamespaceScope): string | null {
  const raw = ref.text.trim();
  if (raw.startsWith('\\')) return normalizePhpFqn(raw.slice(1));
  const written = normalizePhpFqn(raw);
  const segments = written.split('.');
  const first = segments[0];
  const imported = scope.classes.get(first);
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
