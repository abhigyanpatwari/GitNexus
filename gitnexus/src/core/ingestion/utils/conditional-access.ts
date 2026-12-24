import type { SyntaxNode } from './ast-helpers.js';

/**
 * Null-conditional access. `a?.B().C()` parses as
 * `conditional_access_expression(condition: a, .B().C())`: everything after the
 * `?` is an ordinary call and member chain whose head is a binding (`.B`, or
 * `[0]` for `a?[0]`). The binding has no receiver field, so its receiver is read
 * from the enclosing access. Accesses nest to the right: `a?.B()?.C()` holds
 * `.B()` as the condition of the inner access.
 */
const CONDITIONAL_ACCESS = 'conditional_access_expression';

/** The binding that names a member: `?.Name`. */
export const MEMBER_BINDING = 'member_binding_expression';

/** The binding that is a subscript: `?[0]`. */
export const ELEMENT_BINDING = 'element_binding_expression';

export function isConditionalAccess(node: SyntaxNode): boolean {
  return node.type === CONDITIONAL_ACCESS;
}

function isBinding(node: SyntaxNode): boolean {
  return node.type === MEMBER_BINDING || node.type === ELEMENT_BINDING;
}

/** What follows the `?` of an access. */
function continuation(access: SyntaxNode): SyntaxNode | undefined {
  return access.namedChildren.filter((child) => !child.isExtra).at(-1);
}

/** The part after the last `?`, which decides what kind of value an access yields:
 *  the call `.C()` for `a?.B()?.C()`. Any other node is returned as it is. */
export function conditionalAccessResult(node: SyntaxNode): SyntaxNode {
  let result = node;
  while (isConditionalAccess(result)) {
    const next = continuation(result);
    if (next === undefined) break;
    result = next;
  }
  return result;
}

interface AccessIndex {
  /** By binding: the expression it reads from. */
  readonly receivers: Map<number, SyntaxNode>;
  /** By node whose head is a binding: the access where its spelling begins. */
  readonly starts: Map<number, SyntaxNode>;
}

/**
 * One index for each tree, built on first use. A binding sits as deep as the chain
 * after it is long, and tree-sitter finds a parent by descending from the root, so
 * a climb from every link of a chain would cost the cube of its length.
 */
const indexByTree = new WeakMap<SyntaxNode['tree'], AccessIndex>();

function accessIndex(tree: SyntaxNode['tree']): AccessIndex {
  let index = indexByTree.get(tree);
  if (index !== undefined) return index;
  index = { receivers: new Map(), starts: new Map() };
  indexByTree.set(tree, index);
  // Outer accesses come first, so an inner one knows where its own spelling begins.
  for (const access of tree.rootNode.descendantsOfType(CONDITIONAL_ACCESS)) {
    const condition = access.childForFieldName('condition');
    const chain: SyntaxNode[] = [];
    let head: SyntaxNode | null = continuation(access) ?? null;
    for (; head !== null && !isBinding(head); head = head.firstChild) chain.push(head);
    if (condition === null || head === null) continue;
    index.receivers.set(head.id, condition);
    const start = index.starts.get(access.id) ?? access;
    for (const node of [...chain, head]) index.starts.set(node.id, start);
  }
  return index;
}

/** The receiver of a binding node, or `null` for any other node. */
export function conditionalBindingReceiver(node: SyntaxNode): SyntaxNode | null {
  return isBinding(node) ? (accessIndex(node.tree).receivers.get(node.id) ?? null) : null;
}

/**
 * `node` as the source spells it. A node after a `?` starts at its binding, so
 * its own text (`.B()`) leaves out what it is read from; the spelling is
 * `a?.B()`. `start` is the node where that spelling begins.
 */
export function writtenExpression(node: SyntaxNode): { start: SyntaxNode; text: string } {
  const start = accessIndex(node.tree).starts.get(node.id);
  if (start === undefined) return { start: node, text: node.text };
  return { start, text: start.text.slice(0, node.endIndex - start.startIndex) };
}
