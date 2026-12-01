import type { Capture, CaptureMatch } from 'gitnexus-shared';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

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

export interface PropertyLoopContext {
  readonly outer: SyntaxNode;
  readonly inner: SyntaxNode;
  readonly parent: PropertyLoopContext | null;
}

/** Preserve enclosing loops once per file; the dispatch pass can then exclude
 * iterations that allocate a new receiver, including under nested loops. */
export function synthesizePropertyAssignmentLoop(
  grouped: Record<string, Capture>,
  nodes: Readonly<Record<string, SyntaxNode>>,
  cache: Map<number, PropertyLoopContext | null>,
  matches: CaptureMatch[],
): void {
  const fresh = grouped['@declaration.fresh-object'] !== undefined;
  const owner = fresh ? nodes['@declaration.name'] : nodes['@reference.property-owner'];
  if (!owner) return;
  const uncached: SyntaxNode[] = [];
  let node = owner.parent;
  while (node && !BODY_TYPES.has(node.type) && !cache.has(node.id)) {
    uncached.push(node);
    node = node.parent;
  }
  let context = node ? (cache.get(node.id) ?? null) : null;
  for (let i = uncached.length - 1; i >= 0; i--) {
    const ancestor = uncached[i];
    if (LOOP_TYPES.has(ancestor.type)) {
      if (context) {
        matches.push({
          '@property-loop.child': syntheticCapture('@property-loop.child', ancestor, ''),
          '@property-loop.parent': syntheticCapture('@property-loop.parent', context.inner, ''),
        });
      }
      context = { inner: ancestor, outer: context?.outer ?? ancestor, parent: context };
    }
    cache.set(ancestor.id, context);
  }
  if (fresh && context && isForInitializer(context.inner, owner)) context = context.parent;
  if (!context) return;
  const tag = fresh ? '@declaration.fresh-object-loop' : '@reference.property-loop';
  grouped[tag] = syntheticCapture(tag, fresh ? context.inner : context.outer, '');
}

/** The initializer allocates once on loop entry, before the first iteration. */
function isForInitializer(loop: SyntaxNode, owner: SyntaxNode): boolean {
  if (loop.type !== 'for_statement') return false;
  const initializer = loop.childForFieldName('initializer');
  return (
    initializer !== null &&
    initializer.startIndex <= owner.startIndex &&
    owner.endIndex <= initializer.endIndex
  );
}
