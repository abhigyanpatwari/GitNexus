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

/** True when an `argument` unpacks an iterable/array (`...$args`). */
export const isVariadicUnpackingArg = (arg: SyntaxNode): boolean =>
  arg.children.some((c) => c.type === 'variadic_unpacking' || c.type === '...');

/**
 * Argument bound to `named` by label, else the value at `positionalIndex` (0-based).
 * Stops scanning at an unpacked argument (`...$args`), returning any argument already
 * matched before it (and undefined if none matched yet).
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
    if (isVariadicUnpackingArg(arg)) return byName ?? positional;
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
