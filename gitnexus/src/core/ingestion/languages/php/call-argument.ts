/**
 * Positional / named PHP call arguments (PHP 8+ named args may be reordered).
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';

/** Value expression of an `argument` (excluding the `name:` label). */
export function phpArgumentValue(arg: SyntaxNode): SyntaxNode | undefined {
  const label = arg.childForFieldName('name');
  for (let i = arg.namedChildCount - 1; i >= 0; i--) {
    const child = arg.namedChild(i);
    if (child !== null && child.type !== 'comment' && (label === null || child.id !== label.id)) {
      return child;
    }
  }
  return undefined;
}

/**
 * Argument bound to `named` by label, else the value at `positionalIndex` (0-based).
 * Returns undefined when unpacked (`...$args`) is present.
 */
export function namedOrPositionalArgument(
  call: SyntaxNode,
  named: string,
  positionalIndex: number,
): SyntaxNode | undefined {
  const args = call.childForFieldName('arguments');
  if (!args) return undefined;
  let position = 0;
  let positional: SyntaxNode | undefined;
  let byName: SyntaxNode | undefined;
  for (const arg of args.namedChildren) {
    if (arg.type !== 'argument') continue;
    if (arg.children.some((c) => c.type === '...')) return undefined;
    const label = arg.childForFieldName('name')?.text;
    const value = phpArgumentValue(arg);
    if (label !== undefined) {
      if (label === named) byName = value;
    } else if (position++ === positionalIndex) {
      positional = value;
    }
  }
  return byName ?? positional;
}
