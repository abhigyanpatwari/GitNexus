import type { Scope, TypeRef } from 'gitnexus-shared';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { unwrapTransparentReceiver } from '../../utils/call-analysis.js';
import { goRangeExpressionType, type GoExpressionTypeContext } from './expression-types.js';
import { rangeTypeAt } from './instantiated-range.js';
import { GO_RANGE_INTEGERS, type GoNamedRangeTypes } from './named-range-types.js';

const BASIC_TYPES = new Set([
  ...GO_RANGE_INTEGERS,
  'bool',
  'string',
  'float32',
  'float64',
  'complex64',
  'complex128',
]);

/** The receive operands are evaluated before the selected case declares its variables. */
export function goSelectReceiveStatement(body: SyntaxNode): SyntaxNode | undefined {
  if (body.type !== 'statement_list') return undefined;
  const receive = body.parent?.childForFieldName('communication');
  if (receive?.type !== 'receive_statement' || !receive.children.some((node) => node.type === ':='))
    return undefined;
  return receive;
}

function receivedElement(
  receive: SyntaxNode,
  header: Scope,
  context: GoExpressionTypeContext,
  namedTypes: GoNamedRangeTypes,
): TypeRef | undefined {
  const right = receive.childForFieldName('right');
  if (!right) return undefined;
  const unary = unwrapTransparentReceiver(right);
  if (unary.childForFieldName('operator')?.type !== '<-') return undefined;
  const operand = unary.childForFieldName('operand');
  const source = operand && goRangeExpressionType(operand, header.id, context);
  if (!source) return undefined;
  const channel = namedTypes.resolve(source, source.declaredSpelling ?? source.rawName, context);
  if (!channel) return undefined;
  const element = /^(?:<-)?chan\s+(.+)$/.exec(channel.declaredSpelling ?? channel.rawName)?.[1];
  if (!element) return undefined;
  const type = channel.rangeVariables?.[0] ?? rangeTypeAt(element, channel);
  // Predeclared basic types have no members. A package can declare its own
  // type under the same name, so verify the spelling where the type was written.
  const spelling = type.declaredSpelling ?? type.rawName;
  if (!BASIC_TYPES.has(spelling)) return type;
  const declaration = lookupNameClaim(type.declaredAtScope, spelling, context.indexes, {
    purpose: 'type',
    position: type.lookupPosition,
  });
  return declaration.status === 'absent' ? undefined : type;
}

export function bindGoSelectReceive(
  clause: SyntaxNode,
  context: GoExpressionTypeContext,
  namedTypes: GoNamedRangeTypes,
): void {
  const body = clause.namedChildren.find((node) => node.type === 'statement_list');
  const receive = body && goSelectReceiveStatement(body);
  const scope = body && context.scopeOf(body);
  const header = context.scopeOf(clause);
  if (!receive || !scope || !header || scope.id === header.id) return;
  const names = receive.childForFieldName('left')?.namedChildren ?? [];
  const claims = new Set(scope.lexicalNames);
  for (const name of names) {
    if (name.type === 'identifier' && name.text !== '_') claims.add(name.text);
  }
  (scope as { lexicalNames?: ReadonlySet<string> }).lexicalNames = claims;
  const first = names[0];
  if (first?.type !== 'identifier' || first.text === '_') return;
  const element = receivedElement(receive, header, context, namedTypes);
  if (element) (scope.typeBindings as Map<string, TypeRef>).set(first.text, element);
}
