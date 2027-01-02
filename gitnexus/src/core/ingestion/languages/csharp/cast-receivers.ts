/**
 * Receivers whose type is written in a cast: `((Cat)o).Speak()`, `(o as Cat)?.Speak()`
 * and a longer chain that starts at one, `((Cat)o).Friend.Speak()`.
 *
 * Such a receiver has no name to look up, but its type is as explicit as that of a
 * declared local. It is therefore given one: a type binding that only the expression
 * itself can see. Generic, qualified, nullable and `dynamic` targets, and a target
 * that names nothing in the repository, then behave as they do for `Cat c; c.Speak()`.
 */

import type { Capture, CaptureMatch } from 'gitnexus-shared';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  extractMixedChain,
  MAX_CHAIN_DEPTH,
  unwrapTransparentReceiver,
  type ElementIndexEvidence,
  type MixedChainStep,
} from '../../utils/call-analysis.js';
import {
  conditionalAccessResult,
  conditionalBindingReceiver,
} from '../../utils/conditional-access.js';
import { encodeReceiverChain } from '../../utils/receiver-chain-codec.js';

function castTarget(node: SyntaxNode): SyntaxNode | null {
  if (node.type === 'cast_expression') return node.childForFieldName('type');
  if (node.type === 'as_expression') return node.childForFieldName('right');
  return null;
}

/** What `node` is read from, or `null` when it is not an access. */
function accessedExpression(node: SyntaxNode): SyntaxNode | null {
  switch (node.type) {
    case 'invocation_expression':
      return node.childForFieldName('function');
    case 'member_access_expression':
    case 'element_access_expression':
      return node.childForFieldName('expression');
    case 'conditional_access_expression':
      return conditionalAccessResult(node);
    case 'await_expression':
      return node.namedChildren.find((child) => child.type !== 'comment') ?? null;
    default:
      return conditionalBindingReceiver(node);
  }
}

/** The cast at the start of a receiver. A call and its member are two nodes of one step. */
function leadingCast(receiver: SyntaxNode): SyntaxNode | undefined {
  let current = unwrapTransparentReceiver(receiver);
  for (let depth = 0; depth <= MAX_CHAIN_DEPTH * 3; depth++) {
    if (castTarget(current)) return current;
    const inner = accessedExpression(current);
    if (!inner || inner.id === current.id) return undefined;
    current = unwrapTransparentReceiver(inner);
  }
  return undefined;
}

/**
 * The steps from the cast to `receiver`. The shared walk ends at a step in parentheses,
 * `(((Cat)o).Friend).Next()`, so it is continued from there.
 */
function stepsFromCast(
  receiver: SyntaxNode,
  cast: SyntaxNode,
  indexOperand: ElementIndexEvidence,
): MixedChainStep[] | undefined {
  const steps: MixedChainStep[] = [];
  let current = unwrapTransparentReceiver(receiver);
  while (steps.length < MAX_CHAIN_DEPTH) {
    const walked = extractMixedChain(current, undefined, indexOperand);
    if (!walked?.baseReceiverName) return undefined;
    steps.unshift(...walked.chain);
    if (walked.baseReceiverName === cast.text) return steps;
    do {
      const inner = accessedExpression(current);
      if (!inner || inner.id === current.id) return undefined;
      current = unwrapTransparentReceiver(inner);
    } while (current.text !== walked.baseReceiverName);
  }
  return undefined;
}

/**
 * Names the cast at the start of `receiver` in the reference's captures, and returns
 * the binding that types that name. Run it before the receiver chain is captured: the
 * chain's format has no room for the cast's own text, `o as Cat`.
 */
export function bindCsharpCastReceiver(
  group: Record<string, Capture>,
  receiver: SyntaxNode | undefined,
  reference: SyntaxNode | undefined,
  indexOperand: ElementIndexEvidence,
): CaptureMatch | undefined {
  const cast = receiver && reference && leadingCast(receiver);
  const type = cast && castTarget(cast);
  if (!type) return undefined;
  // No identifier contains a `#`, so this cannot meet a name from the source.
  const name = `cast#${cast.startIndex}-${reference.endIndex}`;

  if (unwrapTransparentReceiver(receiver).id === cast.id) {
    group['@reference.receiver'] = { ...group['@reference.receiver'], text: name };
  } else {
    const steps = stepsFromCast(receiver, cast, indexOperand);
    const chain = steps && encodeReceiverChain(name, steps);
    if (chain === undefined) return undefined;
    const tag = '@reference.receiver-chain';
    group[tag] = syntheticCapture(tag, receiver, chain);
  }

  // A binding holds from the end of its anchor. That has to be where the expression
  // starts: the cast's parenthesis, or the cast itself in `((Cat)o)?.Speak()`, whose
  // call node begins after it.
  const first = cast.startIndex < reference.startIndex ? cast : reference;
  const anchor = syntheticCapture('@type-binding.annotation', first, '');
  const { startLine, startCol } = anchor.range;
  return {
    '@type-binding.annotation': {
      ...anchor,
      range: { startLine, startCol, endLine: startLine, endCol: startCol },
    },
    '@type-binding.name': syntheticCapture('@type-binding.name', cast, name),
    '@type-binding.type': nodeToCapture('@type-binding.type', type),
    '@type-binding.extent': syntheticCapture('@type-binding.extent', reference, ''),
    '@csharp.cast-target': syntheticCapture('@csharp.cast-target', type, ''),
  };
}
