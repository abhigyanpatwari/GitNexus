import type { Capture } from 'gitnexus-shared';
import {
  anonymousDefaultKeyword,
  classExpressionBinding,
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
import { unwrapLiteral } from './identifiers.js';

type ClassAnnotation = (expression: SyntaxNode) => boolean;

function boundClassIdentity(
  type: SyntaxNode | undefined,
  captures: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  annotation?: ClassAnnotation,
) {
  const variable = nodes['@declaration.variable'] ?? nodes['@declaration.const'];
  const value = variable && nodes['@declaration.name']?.parent?.childForFieldName('value');
  const expression = type ?? (value && unwrapLiteral(value));
  const name = expression && classExpressionBinding(expression);
  if (!name || annotation?.(expression)) return true;
  // Publish the class itself, without a competing variable binding.
  if (variable) return false;
  nodes['@declaration.name'] = name;
  captures['@declaration.name'] = syntheticCapture('@declaration.name', name, name.text);
  delete captures['@class.expression'];
  return true;
}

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

function qualifyDeclaration(
  captures: Record<string, Capture>,
  declaration: SyntaxNode,
  owner: string | undefined,
  member?: string,
) {
  if (owner !== undefined)
    captures['@declaration.qualified_name'] = syntheticCapture(
      '@declaration.qualified_name',
      declaration,
      member === undefined ? owner : `${owner}.${member}`,
    );
}

/** Keep class scope declarations on the graph's owner/member IDs. Parentheses
 * preserve the export or object key that names an anonymous callable. */
export function synthesizeTsJsClassIdentity(
  captures: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  annotation?: ClassAnnotation,
): boolean {
  const type =
    nodes['@declaration.class'] ??
    nodes['@declaration.interface'] ??
    nodes['@declaration.enum'] ??
    nodes['@declaration.type_alias'];
  if (!boundClassIdentity(type, captures, nodes, annotation)) return false;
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
    qualifyDeclaration(captures, type, resolveTsJsContainerTypeOwner(type)?.name);
    return true;
  }
  const member =
    nodes['@declaration.method'] ??
    nodes['@declaration.constructor'] ??
    nodes['@declaration.property'];
  const name = captures['@declaration.name'];
  if (member === undefined || name === undefined) return true;
  qualifyDeclaration(captures, member, enclosingMemberOwner(member)?.name, name.text);
  return true;
}
