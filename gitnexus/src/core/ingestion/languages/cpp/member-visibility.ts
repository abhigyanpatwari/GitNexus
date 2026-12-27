import type { FieldVisibility } from '../../field-types.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

// Members in the same tree keep their numeric IDs even if tree-sitter
// creates new JS wrappers. Methods and fields share one scan per body.
const memberAccess = new WeakMap<SyntaxNode['tree'], Map<number, FieldVisibility>>();

export function extractCppVisibility(node: SyntaxNode): FieldVisibility {
  const anchor = node.parent?.type === 'template_declaration' ? node.parent : node;
  const list = anchor.parent;
  if (list?.type !== 'field_declaration_list') return 'private';
  let access = memberAccess.get(list.tree);
  if (!access) {
    access = new Map();
    memberAccess.set(list.tree, access);
  }
  const cached = access.get(anchor.id);
  if (cached) return cached;
  const container = list.parent?.type;
  let current: FieldVisibility =
    container === 'struct_specifier' || container === 'union_specifier' ? 'public' : 'private';
  for (const member of list.namedChildren) {
    if (member.type === 'access_specifier') {
      const label = member.text;
      if (label === 'public' || label === 'protected' || label === 'private') current = label;
    } else {
      access.set(member.id, current);
    }
  }
  return access.get(anchor.id) ?? 'private';
}
