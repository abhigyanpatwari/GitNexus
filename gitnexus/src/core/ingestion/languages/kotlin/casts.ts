/**
 * Types written in a cast: `(x as Dog).bark()`, `(x as? Dog)?.bark()`, a longer chain
 * that starts at one, `(x as Dog).friend.bark()`, and `x` itself after `x as Dog`.
 */

import {
  type Capture,
  type CaptureMatch,
  type ParsedFile,
  type Range,
  type ReferenceSite,
  type Scope,
  type SourcePosition,
  type TypeBindingTakeover,
  type TypeRef,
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
import type { SemanticModel } from '../../model/semantic-model.js';
import { decodeReceiverChain, encodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { kotlinCastType } from './argument-types.js';
import { declarationPosition } from './package-facts.js';
import { kotlinSmartCasts } from './capture-side-channel.js';
import {
  kotlinTypeOwner,
  kotlinTypeWithMember,
  otherTypes,
  type MemberStep,
} from './member-lookup.js';

const CHAIN_NODES = new Set([
  'call_expression',
  'navigation_expression',
  'indexing_expression',
  'parenthesized_expression',
  'postfix_expression',
]);

const firstOperand = (node: SyntaxNode): SyntaxNode | undefined =>
  node.namedChildren.find((child) => !child.isExtra);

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

/** The types of a smart-cast value without those that another one includes. */
function combinedTypes(
  before: readonly TypeRef[],
  cast: TypeRef,
  scopes: ScopeResolutionIndexes,
): TypeRef[] {
  const ownerOf = (type: TypeRef) => kotlinTypeOwner(type, scopes).definition;
  const includes = (type: TypeRef, other: TypeRef) => {
    const owner = ownerOf(type);
    const base = ownerOf(other);
    return (
      !!owner &&
      !!base &&
      (owner.nodeId === base.nodeId ||
        scopes.methodDispatch.mroFor(owner.nodeId).includes(base.nodeId))
    );
  };
  // Nothing is known of a class outside the repository, so it cannot hide the other type.
  const known = before.filter(ownerOf);
  if (!ownerOf(cast)) return known.length ? [...known] : [cast];
  if (known.some((type) => includes(type, cast))) return [...known];
  return [...known.filter((type) => !includes(cast, type)), cast];
}

/** Combines the types of `x` before and after each `x as Swimmer`. */
export function bindKotlinSmartCasts(
  file: ParsedFile,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel | undefined,
): void {
  const positions = kotlinSmartCasts.get(file.filePath);
  if (!positions) return;
  const casts = new Set(positions);
  for (const scope of file.scopes) {
    for (const [name, entries] of scope.typeBindingTakeovers ?? []) {
      const combined: TypeBindingTakeover[] = [];
      for (const [slot, entry] of entries.entries()) {
        if (!entry.type || !casts.has(smartCastKey(name, entry.declaration))) continue;
        const declared = findReceiverTypeBinding(scope.id, name, scopes, {
          position: entry.declaration,
        });
        const before = declared ? [declared, ...(otherTypes.get(declared) ?? [])] : [];
        // The cast also rules out null.
        const [first, ...others] = combinedTypes(before, entry.type, scopes).map(withoutNull);
        const bound = { ...entry, type: first };
        (entries as TypeBindingTakeover[])[slot] = bound;
        if (!others.length) continue;
        otherTypes.set(first, others);
        combined.push(bound);
      }
      // A later cast of the same value follows, and its types win.
      if (model)
        for (const span of combined) bindMembersOfCast(file, scope, name, span, scopes, model);
    }
  }
}

function withoutNull(type: TypeRef): TypeRef {
  return { ...type, declaredSpelling: type.declaredSpelling?.replace(/\?+$/, '') };
}

const isBefore = (a: SourcePosition, b: SourcePosition) =>
  a.startLine < b.startLine || (a.startLine === b.startLine && a.startCol < b.startCol);

/**
 * Shared lookup reads one type for `x` in `x.swim()`. Give each such expression in the
 * span the type that has the member.
 */
export function bindMembersOfCast(
  file: ParsedFile,
  scope: Scope,
  name: string,
  span: Pick<TypeBindingTakeover, 'from' | 'until' | 'type'>,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): void {
  const type = span.type;
  if (!type || !otherTypes.has(type)) return;
  const added: TypeBindingTakeover[] = [];
  for (const site of file.referenceSites) {
    const at = site.atRange;
    if (isBefore(at, span.from) || (span.until && !isBefore(at, span.until))) continue;
    const step = firstStep(site, name);
    if (!step || !readsNameOf(scope, site, name, scopes)) continue;
    const until = { startLine: at.endLine, startCol: at.endCol };
    const member = kotlinTypeWithMember(type, step, site, scopes, model);
    // Also when it is the same type: the expression can be an argument of another one.
    added.push({ from: at, until, declaration: at, type: member });
  }
  if (!added.length) return;
  const takeovers = new Map(scope.typeBindingTakeovers);
  const all = [...(takeovers.get(name) ?? []), ...added];
  all.sort((a, b) => Number(isBefore(b.from, a.from)) - Number(isBefore(a.from, b.from)));
  takeovers.set(name, all);
  (scope as { typeBindingTakeovers?: Scope['typeBindingTakeovers'] }).typeBindingTakeovers =
    takeovers;
}

function firstStep(site: ReferenceSite, name: string): MemberStep | undefined {
  const chain = decodeReceiverChain(site.receiverChain);
  if (chain) {
    const step = chain.baseReceiverName === name ? chain.steps[0] : undefined;
    if (step?.kind === 'index') return { kind: 'call', name: 'get' };
    return step?.name
      ? { kind: step.kind === 'call' ? 'call' : 'field', name: step.name }
      : undefined;
  }
  if (site.explicitReceiver?.name !== name) return undefined;
  return site.kind === 'call'
    ? { kind: 'call', name: site.name, site }
    : { kind: 'field', name: site.name };
}

/** Does no scope between the two declare the name again? */
function readsNameOf(
  scope: Scope,
  site: ReferenceSite,
  name: string,
  scopes: ScopeResolutionIndexes,
): boolean {
  const tree = scopes.scopeTree;
  for (let at = tree.getScope(site.inScope); at; at = tree.getParent(at.id)) {
    if (at.id === scope.id) return true;
    if (at.typeBindings.has(name) || at.typeBindingTakeovers?.has(name)) return false;
  }
  return false;
}

/** The declaration of `val x = y as Dog` starts where the smart cast of `y` does. */
export function smartCastKey(name: string, range: Range): string {
  return `${name}@${declarationPosition(range)}`;
}
