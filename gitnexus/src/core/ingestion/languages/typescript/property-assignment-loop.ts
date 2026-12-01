import type { Capture, CaptureMatch } from 'gitnexus-shared';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

export const propertyAssignmentQuery = `
(assignment_expression
  left: (member_expression
    object: (_) @reference.property-owner
    property: (property_identifier) @reference.property-key @reference.value-ref)
  "=")`;

/** Arithmetic and bitwise assignment compute a new primitive. Logical
 * assignment can actually store the RHS and retains its callable-flow facts. */
export function callableAssignment(node: SyntaxNode): readonly [] | undefined {
  if (node.type !== 'augmented_assignment_expression') return undefined;
  const operator = node.childForFieldName('operator')?.type;
  return operator === '&&=' || operator === '||=' || operator === '??=' ? undefined : [];
}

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
  let context = enclosingPropertyLoops(owner, cache, matches);
  if (fresh && context && isForInitializer(context.inner, owner)) context = context.parent;
  // A hoisted binding may still hold the previous iteration's object before
  // its initializer executes. Only narrow when allocation starts the body and
  // the loop's header contains no earlier call.
  if (
    fresh &&
    grouped['@declaration.var-owner'] &&
    context &&
    !startsEachIteration(owner, context.inner)
  )
    return;
  if (!context) return;
  const tag = fresh ? '@declaration.fresh-object-loop' : '@reference.property-loop';
  grouped[tag] = syntheticCapture(tag, fresh ? context.inner : context.outer, '');
}

function startsEachIteration(owner: SyntaxNode, loop: SyntaxNode): boolean {
  const declaration = owner.parent?.parent;
  const body = loop.childForFieldName('body');
  if (
    !declaration ||
    !body ||
    body.firstNamedChild?.id !== declaration.id ||
    declaration.firstNamedChild?.id !== owner.parent?.id ||
    owner.parent?.childForFieldName('value')?.namedChildCount !== 0
  )
    return false;
  // A call in the loop header can still observe the previous allocation.
  return loop.namedChildren.every(
    (child) =>
      child.id === body.id ||
      (child.type !== 'call_expression' && child.descendantsOfType('call_expression').length === 0),
  );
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

function enclosingPropertyLoops(
  owner: SyntaxNode,
  cache: Map<number, PropertyLoopContext | null>,
  matches: CaptureMatch[],
): PropertyLoopContext | null {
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
  return context;
}

export function propertyValueNode(value: SyntaxNode | undefined): SyntaxNode | undefined {
  while (value !== undefined) {
    if (
      ![
        'parenthesized_expression',
        'as_expression',
        'satisfies_expression',
        'type_assertion',
        'non_null_expression',
      ].includes(value.type)
    )
      return value;
    const operands = value.namedChildren.filter((child) => !child.isExtra);
    value = value.type === 'type_assertion' ? operands.at(-1) : operands[0];
  }
  return undefined;
}

/** A free-standing block executes with its parent. Memoize shared block ancestry. */
export function isDefinitePropertyBody(
  node: SyntaxNode | null,
  cache: Map<number, boolean>,
): boolean {
  const path: number[] = [];
  let body = node;
  let definite = false;
  while (body !== null) {
    const known = cache.get(body.id);
    if (known !== undefined) {
      definite = known;
      break;
    }
    path.push(body.id);
    if (body.type === 'program') {
      definite = true;
      break;
    }
    if (body.type !== 'statement_block') break;
    const parent = body.parent;
    if (parent?.type !== 'statement_block' && parent?.type !== 'program') {
      definite = BODY_TYPES.has(parent?.type ?? '');
      break;
    }
    body = parent;
  }
  for (const id of path) cache.set(id, definite);
  return definite;
}
