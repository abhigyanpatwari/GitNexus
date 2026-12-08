import type { Scope, TypeRef } from 'gitnexus-shared';
import { isGoPredeclaredScalar } from './basic-types.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { unwrapTransparentReceiver } from '../../utils/call-analysis.js';
import { goRangeExpressionType, type GoExpressionTypeContext } from './expression-types.js';
import { rangeTypeAt } from './instantiated-range.js';
import type { GoNamedRangeTypes } from './named-range-types.js';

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
  return isGoPredeclaredScalar(type, context.indexes) ? undefined : type;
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
