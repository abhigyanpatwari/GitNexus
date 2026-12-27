import type { Capture } from 'gitnexus-shared';
import {
  anonymousDefaultKeyword,
  resolveTsJsContainerTypeOwner,
} from '../../class-extractors/configs/typescript-javascript.js';
import {
  outerParenthesizedExpression,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import {
  groupedCallableOwner,
  immediateArgumentInvocation,
  pairKeyName,
} from './unbound-callables.js';

function enclosingMemberOwner(member: SyntaxNode) {
  for (let parent = member.parent; parent !== null; parent = parent.parent) {
    if (parent.type === 'object_type' && parent.parent?.type === 'type_alias_declaration')
      return resolveTsJsContainerTypeOwner(parent.parent);
    // Object members and executable-body locals belong to their own scope.
    if (
      parent.type === 'object' ||
      parent.type === 'object_type' ||
      parent.type === 'statement_block'
    )
      return null;
    if (
      parent.type === 'class' ||
      parent.type === 'class_declaration' ||
      parent.type === 'abstract_class_declaration' ||
      parent.type === 'interface_declaration'
    )
      return resolveTsJsContainerTypeOwner(parent);
  }
  return null;
}

function markImmediateInvocation(
  candidate: SyntaxNode,
  captures: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
) {
  // Expression statements already produce their own callback definition.
  if (
    nodes['@callable.argument'] &&
    (candidate.parent?.parent?.parent?.type === 'expression_statement' ||
      !immediateArgumentInvocation(candidate))
  )
    return false;
  // The function itself is the target. Its private name cannot bind surrounding reads.
  nodes['@callable.unbound'] = candidate;
  captures['@callable.unbound'] = syntheticCapture('@callable.unbound', candidate, '');
  if (candidate.childForFieldName('name'))
    captures['@declaration.binding-name'] = syntheticCapture(
      '@declaration.binding-name',
      candidate,
      '',
    );
  return true;
}

/** Keep class scope declarations on the graph's owner/member IDs. Parentheses
 * preserve the export or object key that names an anonymous callable. */
export function synthesizeTsJsClassIdentity(
  captures: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
): boolean {
  const type =
    nodes['@declaration.class'] ??
    nodes['@declaration.interface'] ??
    nodes['@declaration.enum'] ??
    nodes['@declaration.type_alias'];
  const candidate = type ?? nodes['@declaration.function'];
  if (
    !type &&
    candidate &&
    !nodes['@declaration.name'] &&
    (nodes['@callable.argument'] || groupedCallableOwner(candidate))
  )
    return markImmediateInvocation(candidate, captures, nodes);
  if (
    candidate &&
    !nodes['@declaration.name'] &&
    (type ||
      candidate.parent?.type === 'parenthesized_expression' ||
      candidate.parent?.type === 'pair')
  ) {
    const owner = type ? undefined : outerParenthesizedExpression(candidate).parent;
    const key = owner?.type === 'pair' ? owner.childForFieldName('key') : null;
    const keyword = anonymousDefaultKeyword(candidate);
    const text = pairKeyName(key) ?? keyword?.text;
    const name =
      key?.namedChildren.find((child) => child.type === 'string_fragment' && child.text === text) ??
      key ??
      keyword;
    if (!name || !text) return false;
    nodes['@declaration.name'] = name;
    captures['@declaration.name'] = syntheticCapture('@declaration.name', name, text);
  }
  if (type !== undefined) {
    const owner = resolveTsJsContainerTypeOwner(type);
    if (owner !== null) {
      captures['@declaration.qualified_name'] = syntheticCapture(
        '@declaration.qualified_name',
        type,
        owner.name,
      );
    }
    return true;
  }
  const member =
    nodes['@declaration.method'] ??
    nodes['@declaration.constructor'] ??
    nodes['@declaration.property'];
  const name = captures['@declaration.name'];
  if (member === undefined || name === undefined) return true;
  const owner = enclosingMemberOwner(member);
  if (owner !== null) {
    captures['@declaration.qualified_name'] = syntheticCapture(
      '@declaration.qualified_name',
      member,
      `${owner.name}.${name.text}`,
    );
  }
  return true;
}
