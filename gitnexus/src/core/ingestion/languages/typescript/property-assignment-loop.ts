import type { Capture } from 'gitnexus-shared';
import { nodeToCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

const LOOP_TYPES: ReadonlySet<string> = new Set([
  'for_statement',
  'for_in_statement',
  'while_statement',
  'do_statement',
]);

/** Bodies that run separately from the code around them. */
const BODY_TYPES: ReadonlySet<string> = new Set([
  'function_declaration',
  'function_expression',
  'function',
  'arrow_function',
  'method_definition',
  'generator_function',
  'generator_function_declaration',
  'class_static_block',
  'program',
]);

/**
 * Record the outermost loop around a property assignment (`api.k = fn`)
 * within its function as `@reference.property-loop`. A loop that also holds an
 * earlier call can run the assignment before that call on a later iteration,
 * so property dispatch keeps the target there.
 */
export function synthesizePropertyAssignmentLoop(
  grouped: Record<string, Capture>,
  groupedNodes: Readonly<Record<string, SyntaxNode>>,
): void {
  const owner = groupedNodes['@reference.property-owner'];
  if (owner === undefined) return;
  let loop: SyntaxNode | undefined;
  for (let node = owner.parent; node !== null; node = node.parent) {
    if (BODY_TYPES.has(node.type)) break;
    if (LOOP_TYPES.has(node.type)) loop = node;
  }
  if (loop !== undefined) {
    grouped['@reference.property-loop'] = nodeToCapture('@reference.property-loop', loop);
  }
}
