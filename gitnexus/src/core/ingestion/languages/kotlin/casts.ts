/**
 * Types written in a cast: `(x as Dog).bark()`, `(x as? Dog)?.bark()`, a longer chain
 * that starts at one, `(x as Dog).friend.bark()`, and `x` itself after `x as Dog`.
 */

import {
  type Capture,
  type CaptureMatch,
  type ParsedFile,
  type Range,
  type TypeBindingTakeover,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findReceiverTypeBinding } from '../../scope-resolution/scope/walkers.js';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  extractMixedChain,
  MAX_CHAIN_DEPTH,
  unwrapTransparentReceiver,
  type ElementIndexEvidence,
  type MixedChainStep,
} from '../../utils/call-analysis.js';
import { encodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { declarationPosition } from './package-facts.js';
import { kotlinSmartCasts } from './capture-side-channel.js';
import { kotlinTypeOwner } from './member-lookup.js';

const CHAIN_NODES = new Set([
  'call_expression',
  'navigation_expression',
  'indexing_expression',
  'parenthesized_expression',
  'postfix_expression',
]);

const firstOperand = (node: SyntaxNode): SyntaxNode | undefined =>
  node.namedChildren.find((child) => !child.isExtra);

/** The type a cast gives its operand. `as?` adds the null of a failed cast. */
export function kotlinCastType(node: SyntaxNode): { node: SyntaxNode; text: string } | undefined {
  if (node.type !== 'as_expression') return undefined;
  const type = node.namedChildren.filter((child) => !child.isExtra)[1];
  if (type?.type !== 'user_type' && type?.type !== 'nullable_type') return undefined;
  const safe = node.children.some((child) => child.type === 'as?');
  return { node: type, text: safe && !type.text.endsWith('?') ? type.text + '?' : type.text };
}

/** What `node` is read from, or `undefined` when it is not an access. */
function accessedExpression(node: SyntaxNode): SyntaxNode | undefined {
  return CHAIN_NODES.has(node.type) ? firstOperand(node) : undefined;
}

/** The cast at the start of an expression. A call and its member are two nodes of one step. */
function leadingCast(expression: SyntaxNode): SyntaxNode | undefined {
  let current = unwrapTransparentReceiver(expression);
  for (let depth = 0; depth <= MAX_CHAIN_DEPTH * 2; depth++) {
    if (current.type === 'as_expression') return current;
    const inner = accessedExpression(current);
    if (!inner) return undefined;
    current = unwrapTransparentReceiver(inner);
  }
  return undefined;
}

/**
 * The steps from the cast to `receiver`. The shared walk ends at a step in parentheses,
 * `((x as Dog).friend).next()`, so it is continued from there.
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
      if (!inner) return undefined;
      current = unwrapTransparentReceiver(inner);
    } while (current.text !== walked.baseReceiverName);
  }
  return undefined;
}

/**
 * Such a receiver has no name to look up, but its type is as explicit as that of a
 * declared local. Give it one: a type binding that only the expression itself can see.
 * A type that names nothing in the repository then behaves as it does for a local.
 *
 * Run it before the receiver chain is captured: the chain's format has no room for the
 * cast's own text.
 */
export function bindKotlinCastReceiver(
  group: Record<string, Capture>,
  receiver: SyntaxNode | undefined,
  reference: SyntaxNode | undefined,
  indexOperand: ElementIndexEvidence,
): CaptureMatch | undefined {
  const cast = receiver && reference && leadingCast(receiver);
  const type = cast && kotlinCastType(cast);
  if (!type) return undefined;
  // No identifier contains a `#`, so this cannot meet a name from the source.
  const name = `cast#${cast.startIndex}-${reference.endIndex}`;
  let text = type.text;
  if (unwrapTransparentReceiver(receiver).id === cast.id) {
    group['@reference.receiver'] = { ...group['@reference.receiver'], text: name };
    // Only a null check can stand between the parentheses and the member.
    if (/!!\s*\)*$/.test(receiver.text)) text = text.replace(/\?$/, '');
  } else {
    const steps = stepsFromCast(receiver, cast, indexOperand);
    const chain = steps && encodeReceiverChain(name, steps);
    if (chain === undefined) return undefined;
    const tag = '@reference.receiver-chain';
    group[tag] = syntheticCapture(tag, receiver, chain);
  }
  // A binding holds from the end of its anchor, which is where the expression starts.
  const anchor = syntheticCapture('@type-binding.annotation', reference, '');
  const { startLine, startCol } = anchor.range;
  return {
    '@type-binding.annotation': {
      ...anchor,
      range: { startLine, startCol, endLine: startLine, endCol: startCol },
    },
    '@type-binding.name': syntheticCapture('@type-binding.name', cast, name),
    '@type-binding.type': syntheticCapture('@type-binding.type', type.node, text),
    '@type-binding.extent': syntheticCapture('@type-binding.extent', reference, ''),
  };
}

interface SmartCast {
  /** The operand, `x` in `x as Dog`. */
  readonly name: SyntaxNode;
  readonly type: SyntaxNode;
  readonly statement: SyntaxNode;
}

/** The statement that starts with this cast, so that nothing after it runs when it fails. */
export function kotlinSmartCastStatement(cast: SyntaxNode): SmartCast | undefined {
  const type = kotlinCastType(cast);
  const name = firstOperand(cast);
  // A failed `as?` leaves the operand as it was.
  if (!type || name?.type !== 'simple_identifier' || type.text.endsWith('?')) return undefined;
  let statement = cast;
  for (let depth = 0; depth <= MAX_CHAIN_DEPTH * 3; depth++) {
    const parent = statement.parent;
    if (parent?.type === 'statements')
      return statement.nextNamedSibling ? { name, type: type.node, statement } : undefined;
    if (parent?.type !== 'property_declaration') {
      // Only the start of a chain always runs: an argument after `?.` may not.
      if (!parent || !CHAIN_NODES.has(parent.type)) return undefined;
      if (firstOperand(parent)?.id !== statement.id) return undefined;
    }
    statement = parent;
  }
  return undefined;
}

/** `x as Dog` types `x` from the end of the statement to the end of its block. */
export function kotlinSmartCastBinding({ name, type, statement }: SmartCast): CaptureMatch {
  return {
    '@type-binding.annotation': nodeToCapture('@type-binding.annotation', statement),
    '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
    '@type-binding.type': nodeToCapture('@type-binding.type', type),
    '@type-binding.extent': nodeToCapture('@type-binding.extent', statement.parent ?? statement),
  };
}

/**
 * After `x as Swimmer` Kotlin sees both the declared type of `x` and `Swimmer`, but a
 * binding holds one type. Keep the cast's when it includes the members of the declared
 * one, and otherwise the declared type.
 */
export function dropWideningCasts(file: ParsedFile, scopes: ScopeResolutionIndexes): void {
  const positions = kotlinSmartCasts.get(file.filePath);
  if (!positions) return;
  const casts = new Set(positions);
  for (const scope of file.scopes) {
    for (const [name, entries] of scope.typeBindingTakeovers ?? []) {
      const kept = entries.filter((entry) => {
        if (!casts.has(smartCastKey(name, entry.declaration)) || !entry.type) return true;
        const declared = findReceiverTypeBinding(scope.id, name, scopes, {
          position: entry.declaration,
        });
        const before = declared && kotlinTypeOwner(declared, scopes).definition;
        if (!before) return true;
        const after = kotlinTypeOwner(entry.type, scopes).definition;
        return (
          after !== undefined &&
          (after.nodeId === before.nodeId ||
            scopes.methodDispatch.mroFor(after.nodeId).includes(before.nodeId))
        );
      });
      if (kept.length !== entries.length)
        (scope.typeBindingTakeovers as Map<string, readonly TypeBindingTakeover[]>).set(name, kept);
    }
  }
}

/** The declaration of `val x = y as Dog` starts where the smart cast of `y` does. */
export function smartCastKey(name: string, range: Range): string {
  return `${name}@${declarationPosition(range)}`;
}
