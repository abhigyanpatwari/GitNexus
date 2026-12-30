import type { Capture, CaptureMatch } from 'gitnexus-shared';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

export const propertyAssignmentQuery = `
(pair
  key: [(computed_property_name) (string) (number)] @reference.property-key
  value: [(identifier) @reference.name (parenthesized_expression)] @reference.value-ref)

(assignment_expression
  left: [
    (member_expression
      object: (_) @reference.property-owner
      property: (property_identifier) @reference.property-key @reference.value-ref)
    (subscript_expression
      object: (_) @reference.property-owner
      index: (_) @reference.property-key @reference.value-ref)
    (parenthesized_expression) @reference.property-owner
  ]
  "=")`;

/** The comma operator evaluates each operand but only the last supplies the value. */
export function lastOperand(expression: SyntaxNode) {
  let value = expression.lastNamedChild;
  while (value?.isExtra) value = value.previousNamedSibling;
  return value;
}

export const LOOP_TYPES: ReadonlySet<string> = new Set([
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
  firstBodyStatement?: number | null;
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
  if (!context) return;
  const tag = fresh ? '@declaration.fresh-object-loop' : '@reference.property-loop';
  const allocation =
    fresh && grouped['@declaration.var-owner'] ? varAllocationInLoop(owner, context) : '';
  if (allocation !== undefined)
    grouped[tag] = syntheticCapture(tag, fresh ? context.inner : context.outer, allocation);
}

function containsCall(node: SyntaxNode): boolean {
  return node.type === 'call_expression' || node.descendantsOfType('call_expression').length > 0;
}

function firstBodyStatement(context: PropertyLoopContext, body: SyntaxNode): number | null {
  if (context.firstBodyStatement === undefined) {
    const first = body.firstNamedChild;
    context.firstBodyStatement =
      (first?.isExtra ? body.namedChildren.find((child) => !child.isExtra) : first)?.id ?? null;
  }
  return context.firstBodyStatement;
}

/** A hoisted var can still hold its previous value in the header or while its
 * initializer is evaluating. A nonempty literal allocates just like an empty one. */
function varAllocationInLoop(
  owner: SyntaxNode,
  context: PropertyLoopContext,
): 'each-iteration' | 'receiver-guard' | undefined {
  const loop = context.inner;
  const declaration = owner.parent?.parent;
  const body = loop.childForFieldName('body');
  const value = owner.parent?.childForFieldName('value');
  if (
    !body ||
    firstBodyStatement(context, body) !== declaration?.id ||
    declaration?.firstNamedChild?.id !== owner.parent?.id ||
    !value ||
    containsCall(value)
  )
    return undefined;
  if (loop.namedChildren.every((child) => child.id === body.id || !containsCall(child)))
    return 'each-iteration';
  // With no independent assignment to this var, its own optional call cannot
  // enter the loop that would initialize it. The binding write index validates that premise.
  if (loop.type !== 'while_statement') return undefined;
  const condition = propertyValueNode(loop.childForFieldName('condition') ?? undefined);
  if (condition?.type !== 'call_expression') return undefined;
  const callee = condition.childForFieldName('function');
  if (
    callee?.childForFieldName('optional_chain') &&
    callee.childForFieldName('object')?.text === owner.text
  )
    return 'receiver-guard';
  return undefined;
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

// A later write can reach a read earlier in the same loop on its
// next iteration. Stop at the allocation scope and function boundary.
export function loopWriteBoundary(node: SyntaxNode, owner: SyntaxNode | undefined) {
  let entry: SyntaxNode | null | undefined;
  for (let p = node.parent; p && p.id !== owner?.id && !BODY_TYPES.has(p.type); p = p.parent) {
    if (!LOOP_TYPES.has(p.type) || isForInitializer(p, node)) continue;
    if (propertyValueNode(p.childForFieldName('condition') ?? undefined)?.type === 'false')
      continue;
    const statement = node.parent;
    if (
      statement?.type === 'expression_statement' &&
      statement.parent?.id === p.childForFieldName('body')?.id &&
      statement.nextNamedSibling?.type === 'break_statement'
    )
      continue;
    entry = p.firstChild;
  }
  return entry;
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
