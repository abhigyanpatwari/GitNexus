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

/** Initializers that create a new object each time they run. */
const FRESH_VALUE_TYPES: ReadonlySet<string> = new Set(['object', 'new_expression']);

/** Wrappers that keep the wrapped value: `{} as any`, `({})`. */
const VALUE_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  'as_expression',
  'satisfies_expression',
  'type_assertion',
  'non_null_expression',
  'parenthesized_expression',
]);

/**
 * Facts about a property assignment (`api.k = fn`) that let property dispatch
 * tell whether it can reach an earlier call:
 *   - `@reference.property-loop`: the outermost loop around the assignment
 *     within its function. A loop that also holds the call can run the
 *     assignment first on a later iteration.
 *   - `@reference.property-owner-fresh`: the owner is a `const` in the same
 *     function initialized with `{}` or `new`, so each run of the function
 *     assigns a new object and an earlier run cannot reach this call.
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
  if (isFreshLocalObject(owner)) {
    grouped['@reference.property-owner-fresh'] = nodeToCapture(
      '@reference.property-owner-fresh',
      owner,
    );
  }
}

/** Walk out from the owner to the declaration it names, inside its function. */
function isFreshLocalObject(owner: SyntaxNode): boolean {
  const name = owner.text;
  let child: SyntaxNode = owner;
  for (let node = owner.parent; node !== null; child = node, node = node.parent) {
    if (BODY_TYPES.has(node.type)) return false;
    if (node.type !== 'statement_block') continue;
    const declared = declarationBefore(node, child, name);
    if (declared !== undefined) return declared;
  }
  return false;
}

/** `true`/`false` when a statement of `block` before `use` declares `name`. */
function declarationBefore(block: SyntaxNode, use: SyntaxNode, name: string): boolean | undefined {
  for (const statement of block.namedChildren) {
    if (statement === null || statement.startIndex >= use.startIndex) return undefined;
    if (statement.type !== 'lexical_declaration' && statement.type !== 'variable_declaration') {
      continue;
    }
    for (const declarator of statement.namedChildren) {
      if (declarator?.type !== 'variable_declarator') continue;
      if (declarator.childForFieldName('name')?.text !== name) continue;
      // `let` and `var` can be reassigned to an outer object later.
      const isConst = statement.firstChild?.type === 'const';
      return isConst && isFreshValue(declarator.childForFieldName('value'));
    }
  }
  return undefined;
}

function isFreshValue(value: SyntaxNode | null): boolean {
  let node = value;
  while (node !== null && VALUE_WRAPPER_TYPES.has(node.type)) node = node.firstNamedChild;
  return node !== null && FRESH_VALUE_TYPES.has(node.type);
}
