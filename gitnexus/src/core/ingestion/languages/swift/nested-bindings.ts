/** Lexical binders inside a function that captures a collection parameter.
 * The loop/pattern/closure variable exists only after its initializer and
 * only inside its body. In particular it cannot change the parameter seen
 * by a sibling nested function. */
import type { CaptureMatch } from 'gitnexus-shared';
import { UNRESOLVED_SWIFT_INDEX } from './array-identity.js';
import type { ParameterInfo } from '../../method-types.js';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

interface BindingRegion {
  readonly start: SyntaxNode;
  readonly end: SyntaxNode;
  readonly afterStart?: boolean;
}

function bindingRegion(node: SyntaxNode): BindingRegion | undefined {
  if (node.type === 'guard_statement' || node.type === 'property_declaration') {
    // Declarations and successful guards bind through the rest of this block.
    if (node.parent?.type !== 'statements' || node.nextNamedSibling === null) return undefined;
    return { start: node, end: node.parent, afterStart: true };
  }
  const statements = node.namedChildren.find((child) => child.type === 'statements');
  const opener = statements?.previousSibling;
  return opener && statements ? { start: opener, end: statements } : undefined;
}

const BINDERS = new Set([
  'for_statement',
  'switch_entry',
  'catch_block',
  'if_statement',
  'guard_statement',
  'while_statement',
  'lambda_literal',
  'property_declaration',
]);

function boundRegion(nameNode: SyntaxNode): SyntaxNode | undefined {
  for (let node = nameNode.parent; node !== null; node = node.parent) {
    if (BINDERS.has(node.type)) return node;
    if (node.type === 'statements' || node.type === 'parameter') return undefined;
  }
  return undefined;
}

function declaredName(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === 'capture_list_item' && !parent.childForFieldName('value')) return false;
  if (parent.type === 'lambda_parameter' || parent.type === 'capture_list_item')
    return parent.childForFieldName('name')?.id === node.id;
  if (parent.childrenForFieldName('bound_identifier').some((bound) => bound.id === node.id))
    return true;
  if (parent.type !== 'pattern' || parent.childCount !== 1) return false;
  // Tuple patterns in a declaration/iteration can have bare identifier leaves.
  // An expression pattern in a switch can instead refer to an existing value.
  let pattern = parent;
  while (pattern.parent?.type === 'pattern') {
    pattern = pattern.parent;
    if (pattern.namedChildren.some((c) => c.type === 'value_binding_pattern')) return true;
  }
  const owner = pattern.parent;
  return (
    (owner?.type === 'for_statement' && owner.childForFieldName('item')?.id === pattern.id) ||
    (owner?.type === 'property_declaration' && owner.childForFieldName('name')?.id === pattern.id)
  );
}

function headerBinds(owner: SyntaxNode, name: string): boolean {
  const end =
    owner.namedChildren.find((child) => child.type === 'statements')?.startIndex ??
    owner.childForFieldName('value')?.startIndex ??
    owner.endIndex;
  return owner
    .descendantsOfType('simple_identifier')
    .some(
      (id) =>
        id.startIndex < end &&
        id.text === name &&
        declaredName(id) &&
        boundRegion(id)?.id === owner.id,
    );
}

function crossesCapturedFunction(from: SyntaxNode, body: SyntaxNode, name: string): boolean {
  let nested = false;
  for (let node: SyntaxNode | null = from; node && node.id !== body.id; node = node.parent) {
    if (node.type === 'class_declaration' || node.type === 'protocol_declaration') return false;
    if (node !== from && BINDERS.has(node.type) && headerBinds(node, name)) return false;
    if (node.parent?.type === 'statements') {
      for (let prev = node.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
        if (
          (prev.type === 'property_declaration' || prev.type === 'guard_statement') &&
          headerBinds(prev, name)
        )
          return false;
      }
    }
    if (node.type === 'lambda_literal') nested = true;
    if (node.type !== 'function_declaration' && node.type !== 'init_declaration') continue;
    if (
      node.namedChildren.some(
        (child) =>
          child.type === 'parameter' &&
          child
            .childrenForFieldName('name')
            .some((n) => n.type === 'simple_identifier' && n.text === name),
      )
    )
      return false;
    nested = true;
  }
  return nested;
}

export function nestedParameterBindings(
  body: SyntaxNode,
  parameters: readonly ParameterInfo[],
): CaptureMatch[] {
  // Named program types can also provide an indexed result. A nested binder
  // must cut off that lookup while sibling closures still see the parameter.
  const parametersByName = new Map(parameters.map((p) => [p.name, p]));
  if (!body.descendantsOfType(['function_declaration', 'lambda_literal']).length) return [];
  const out: CaptureMatch[] = [];
  const regions = new Set<number>();
  for (const identifier of body.descendantsOfType('simple_identifier')) {
    const parameter = parametersByName.get(identifier.text);
    if (!parameter?.type || !declaredName(identifier)) continue;
    const owner = boundRegion(identifier);
    if (!owner || !crossesCapturedFunction(owner, body, parameter.name)) continue;
    // A typed local or constructor already has its own binding in the nested function.
    if (
      owner.type === 'property_declaration' &&
      (owner.namedChildren.some((c) => c.type === 'type_annotation') ||
        owner.childForFieldName('value')?.type === 'call_expression')
    )
      continue;
    const region = bindingRegion(owner);
    if (!region) continue;
    const { start, end } = region;
    const position = region.afterStart ? start.endPosition : start.startPosition;
    const range = {
      startLine: position.row + 1,
      startCol: position.column,
      endLine: end.endPosition.row + 1,
      endCol: end.endPosition.column,
    };
    if (!regions.has(owner.id)) {
      regions.add(owner.id);
      out.push({ '@scope.block': { name: '@scope.block', text: '', range } });
    }
    const anchor = { ...range, endLine: range.startLine, endCol: range.startCol };
    // Preserve the existing sugar-rebinding semantics (#4483) in the inner
    // scope, including the written type used by an index on that binding.
    out.push({
      '@type-binding.pattern': { name: '@type-binding.pattern', text: '', range: anchor },
      '@type-binding.name': syntheticCapture('@type-binding.name', identifier, parameter.name),
      '@type-binding.type': syntheticCapture('@type-binding.type', identifier, parameter.type),
      ...(!parameter.type.startsWith('[')
        ? {
            '@type-binding.declared-spelling': syntheticCapture(
              '@type-binding.declared-spelling',
              identifier,
              UNRESOLVED_SWIFT_INDEX,
            ),
          }
        : {}),
      '@type-binding.shadowed': {
        name: '@type-binding.shadowed',
        text: parameter.name,
        range: anchor,
      },
    });
  }
  return out;
}
