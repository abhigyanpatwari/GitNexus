import type { SyntaxNode } from 'tree-sitter';
import type { Change } from './syntax-recovery.js';

const nestedTypes = new Set([
  'constructor_type',
  'function_type',
  'index_signature',
  'lookup_type',
  'parenthesized_type',
  'mapped_type_clause',
  'optional_type',
  'type_annotation',
  'type_arguments',
]);

function beforeQuestion(node: SyntaxNode, source: string) {
  let at = node.endIndex;
  while (at < source.length) {
    if (/\s/u.test(source[at])) {
      at++;
      continue;
    }
    if (source[at] !== '/') return source[at] === '?';
    const comment = node.tree.rootNode.descendantForIndex(at);
    if (comment.type !== 'comment' || comment.endIndex <= at) return false;
    at = comment.endIndex;
  }
}

function resultQuestion(type: SyntaxNode | null | undefined) {
  let node = type;
  while (node && node.type !== 'flow_maybe_type') node = node.lastNamedChild;
  return node?.firstChild?.type === '?' ? node : undefined;
}

// A line break ends the left operand before extends.
function sameLineExtends(left: SyntaxNode, source: string) {
  let keyword = left.nextSibling;
  while (keyword?.type === 'comment') keyword = keyword.nextSibling;
  return (
    keyword?.type === 'extends' &&
    !/[\n\r\u2028\u2029]/u.test(source.slice(left.endIndex, keyword.startIndex))
  );
}

function groupEnd(node: SyntaxNode, source: string) {
  const parent = node.parent;
  if (!parent) return;
  // `keyof` consumes the full constrained operand before the outer question mark.
  if (parent.isError && node.previousSibling?.type === 'keyof')
    return resultQuestion(node.lastNamedChild)?.startIndex;
  if (!nestedTypes.has(parent.type) || (!node.hasError && !beforeQuestion(node, source))) return;
  const [, name] = node.children.filter((child) => child.type !== 'comment');
  if (name?.type === 'type_identifier' && sameLineExtends(name, source)) return name.endIndex;
}

// Both grammars can read the outer question mark as a Flow maybe type,
// moving the constructor result's false branch into the preceding error.
function constructorResultEnd(type: SyntaxNode) {
  // With extra parentheses the error contains the colon as well.
  const sibling = type.nextNamedSibling;
  if (sibling?.isError && sibling.firstChild?.type === ':') return sibling.lastNamedChild?.endIndex;
  const alternative = inferenceBranch(type)?.parent?.childForFieldName('alternative');
  let branch = resultQuestion(alternative)?.previousNamedSibling;
  while (branch?.type === 'comment') branch = branch.previousNamedSibling;
  if (branch?.isError) return branch.lastNamedChild?.endIndex;
}

// With an explicitly grouped binder both grammars can put the constructor
// on the left of extends without reporting a syntax error.
function groupedConstructorResult(node: SyntaxNode, source: string) {
  let group = node.parent;
  if (group?.type !== 'parenthesized_type') return;
  while (group.parent?.type === 'parenthesized_type') group = group.parent;
  let signature = group.parent;
  if (signature?.type !== 'constructor_type') return;
  while (signature.parent?.type === 'constructor_type') signature = signature.parent;
  const condition = signature.parent;
  if (
    condition?.type === 'conditional_type' &&
    condition.childForFieldName('left')?.id === signature.id &&
    sameLineExtends(signature, source) &&
    inferenceBranch(condition)
  )
    return { at: group.startIndex, end: condition.endIndex };
}

// A clean tree can still have a misplaced constructor. Checking keyword
// positions avoids an extra tree traversal.
function* groupedBinders(root: SyntaxNode, source: string) {
  for (const { index } of source.matchAll(/\binfer\b/gu)) {
    const node = root.namedDescendantForIndex(index);
    if (node.type === 'infer_type' && node.startIndex === index) yield node;
  }
}

export function inferChanges(root: SyntaxNode, source: string): Change[] {
  const changes: Change[] = [];
  if (!source.includes('infer')) return changes;
  const { hasError } = root;
  if (!hasError && !source.includes('new')) return changes;
  const nodes = hasError ? root.descendantsOfType('infer_type') : groupedBinders(root, source);
  for (const node of nodes) {
    const grouped = groupedConstructorResult(node, source);
    const end = grouped?.end ?? (hasError ? groupEnd(node, source) : undefined);
    if (end === undefined) continue;
    const at = grouped?.at ?? node.startIndex;
    // Grouping only the binder would put the constructor on the left of extends.
    if (node.parent?.type === 'constructor_type') {
      const result = constructorResultEnd(node.parent);
      if (result === undefined) continue;
      changes.push({ at, end: at, token: '(' }, { at: result, end: result, token: ')' });
    }
    changes.push({ at, end: at, token: '(' }, { at: end, end, token: ')' });
  }
  return changes;
}

// The extends operand disallows a second ungrouped conditional. A parameter
// annotation inherits that restriction, while a return type starts a fresh type.
function permitsConditional(group: SyntaxNode): boolean {
  const condition = group.parent;
  if (
    condition?.type !== 'conditional_type' ||
    condition.childForFieldName('left')?.id !== group.id
  )
    return false;
  let operand = condition;
  while (operand.parent?.type === 'type_annotation') {
    const parameters = operand.parent.parent?.parent;
    if (parameters?.type !== 'formal_parameters' || !parameters.parent) break;
    operand = parameters.parent;
  }
  const enclosing = inferenceBranch(operand)?.parent?.childForFieldName('right');
  return !!enclosing && enclosing.id !== operand.id && enclosing.type !== 'conditional_type';
}

export function validInferChanges(root: SyntaxNode, changes: readonly Change[]): boolean {
  for (let i = 0; i < changes.length; i += 2) {
    const start = changes[i].at;
    const end = changes[i + 1].at;
    // A constructor's two synthetic groups start at the same source offset.
    const content = root.namedDescendantForIndex(start, end);
    const group = content.type === 'parenthesized_type' ? content : content.parent;
    if (
      group?.type !== 'parenthesized_type' ||
      group.startIndex !== start ||
      group.endIndex !== end
    )
      return false;
    const owner = group.parent;
    if (owner?.type === 'constructor_type' && content.type === 'conditional_type') continue;
    if (
      group.firstNamedChild?.type !== 'infer_type' ||
      (owner?.type !== 'index_type_query' && !permitsConditional(group))
    )
      return false;
  }
  return true;
}

// An inferred name belongs to the condition whose extends operand
// contains its declaration. A closer conditional may use it on the left.
export function inferenceBranch(declaration: SyntaxNode) {
  let node: SyntaxNode | null = declaration;
  while (node) {
    const parent: SyntaxNode | null = node.parent;
    if (parent?.type === 'conditional_type' && parent.childForFieldName('right')?.id === node.id)
      return parent.childForFieldName('consequence');
    node = parent;
  }
}
