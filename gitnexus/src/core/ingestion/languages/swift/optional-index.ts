import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { isSameNameOptionalBinding } from './signature-bindings.js';

/** Is the optional parameter definitely unwrapped here? The successful
 * branch of if/while and the continuation of a guard are different scopes. */
function isUnwrappedAt(site: SyntaxNode, name: string, fn: SyntaxNode): boolean {
  const rebinds = (stmt: SyntaxNode): boolean =>
    stmt
      .childrenForFieldName('bound_identifier')
      .some((id) => id.text === name && isSameNameOptionalBinding(id));
  for (let node: SyntaxNode | null = site; node && node.id !== fn.id; node = node.parent) {
    const parent: SyntaxNode | null = node.parent;
    if (
      node.type === 'statements' &&
      parent &&
      (parent.type === 'if_statement' || parent.type === 'while_statement') &&
      parent.namedChildren.find((c) => c.type === 'statements')?.id === node.id &&
      rebinds(parent)
    )
      return true;
    if (parent?.type !== 'statements') continue;
    for (let prev = node.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
      if (prev.type === 'guard_statement' && rebinds(prev)) return true;
      // This declaration supplies its own receiver binding.
      if (
        prev.type === 'property_declaration' &&
        prev.childForFieldName('name')?.childForFieldName('bound_identifier')?.text === name
      )
        return true;
    }
  }
  return false;
}

/** A named Array parameter can supply new element evidence only across a
 * valid access. Optional chaining on the container does not unwrap its element. */
export function swiftOptionalIndexAllowed(subscript: SyntaxNode): boolean {
  const base = subscript.firstNamedChild;
  if (base?.type !== 'simple_identifier') return true;
  for (let fn = subscript.parent; fn; fn = fn.parent) {
    if (fn.type !== 'function_declaration' && fn.type !== 'init_declaration') continue;
    const parameter = swiftMethodConfig.extractParameters?.(fn).find((p) => p.name === base.text);
    if (!parameter) continue;
    const match = /^(?:Swift\.)?Array<(.+)>(\?)?$/.exec(parameter.rawType ?? '');
    if (!match) return true;
    if (
      match[2] &&
      !subscript.children.some((c) => c.type === '?' || c.type === '!') &&
      !isUnwrappedAt(subscript, base.text, fn)
    )
      return false;
    if (match[1]!.trimEnd().endsWith('?')) {
      const next = subscript.nextSibling;
      const parent = subscript.parent;
      return (
        next?.type === '?' ||
        next?.type === '!' ||
        (parent?.type === 'postfix_expression' && parent.lastChild?.text === '!')
      );
    }
    return true;
  }
  return true;
}
