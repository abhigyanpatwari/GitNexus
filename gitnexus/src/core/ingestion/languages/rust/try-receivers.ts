/**
 * Receivers that start at a `?`: `find()?.save()` and `find()?.address.save()`. No name
 * in the source holds the unwrapped value, so the capture gives it one, and
 * `populateRustRangeBindings` binds that name once the declared types are known.
 */

import type { Capture } from 'gitnexus-shared';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  extractMixedChain,
  MAX_CHAIN_DEPTH,
  unwrapTransparentReceiver,
} from '../../utils/call-analysis.js';
import { encodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { rustIndexOperand } from './index-operand.js';

const PREFIX = 'try#';

/** Named after its end, which no two `?` share. No Rust name contains a `#` there. */
export const rustTryName = ({ endPosition: { row, column } }: SyntaxNode): string =>
  `${PREFIX}${row}-${column}`;

export const isRustTryName = (name: string): boolean => name.startsWith(PREFIX);

/** What `node` is read from, or `null` when it is not an access. */
function accessed(node: SyntaxNode): SyntaxNode | null {
  switch (node.type) {
    case 'call_expression':
    case 'generic_function':
      return node.childForFieldName('function');
    case 'field_expression':
      return node.childForFieldName('value');
    case 'await_expression':
    case 'index_expression':
      return node.namedChildren.find((child) => !child.type.endsWith('comment')) ?? null;
    default:
      return null;
  }
}

/** The `?` at the start of a receiver. A call and its member are two nodes of one step. */
function leadingTry(receiver: SyntaxNode): SyntaxNode | undefined {
  let current: SyntaxNode | null = receiver;
  for (let depth = 0; current && depth <= MAX_CHAIN_DEPTH * 3; depth++) {
    current = unwrapTransparentReceiver(current);
    if (current.type === 'try_expression') return current;
    current = accessed(current);
  }
  return undefined;
}

/** Run before the receiver chain is captured, which would otherwise start at the `?` text. */
export function nameRustTryReceiver(
  group: Record<string, Capture>,
  receiver: SyntaxNode | undefined,
): void {
  const start = receiver && leadingTry(receiver);
  if (!start) return;
  const name = rustTryName(start);
  if (unwrapTransparentReceiver(receiver).id === start.id) {
    group['@reference.receiver'] = { ...group['@reference.receiver'], text: name };
    return;
  }
  const extracted = extractMixedChain(receiver, undefined, rustIndexOperand);
  if (extracted?.baseReceiverName !== start.text) return;
  const chain = encodeReceiverChain(name, extracted.chain);
  const tag = '@reference.receiver-chain';
  if (chain !== undefined) group[tag] = syntheticCapture(tag, receiver, chain);
}
