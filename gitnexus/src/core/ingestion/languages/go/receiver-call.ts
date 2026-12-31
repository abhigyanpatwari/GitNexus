import type { ParsedFile, Range, ReferenceSite, TypeRef } from 'gitnexus-shared';
import { typeBindingTakeoverAt } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { projectGoIndexedResult } from './selector.js';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

interface ProducingCall {
  readonly name: string;
  readonly range: Range;
  readonly projectIndexedResult?: (binding: TypeRef) => ReturnType<typeof projectGoIndexedResult>;
}
const producers = new WeakMap<ReferenceSite, ProducingCall>();

function receiverCallSites(file: ParsedFile) {
  const sites = new Map<string, ReferenceSite>();
  for (const site of file.referenceSites) {
    if (site.kind === 'call' && site.explicitReceiver?.name.includes('(')) {
      sites.set(sourceRangeKey(site.atRange), site);
    }
  }
  return sites;
}

function indexedProducer(receiver: SyntaxNode | null) {
  let node = receiver;
  let indexDepth = 0;
  while (node?.type === 'index_expression') {
    node = node.childForFieldName('operand');
    indexDepth++;
  }
  if (node?.type !== 'call_expression') return undefined;
  const fn = node.childForFieldName('function');
  // A single type argument in Make[T]() parses as indexing the package selector.
  const callee = fn?.type === 'index_expression' ? fn.childForFieldName('operand') : fn;
  const member = callee?.type === 'identifier' ? callee : callee?.childForFieldName('field');
  if (!member) return undefined;
  return { node, indexDepth, member, receiver: callee?.childForFieldName('operand') };
}

/** Remember the call expression that supplies the receiver of makeT().Use() or pkg.makeT().Use().
 * A method named make elsewhere in the package cannot supply its result. */
export function recordGoReceiverCalls(
  file: ParsedFile,
  root: SyntaxNode,
  namespaces: ReadonlySet<string>,
): void {
  const sites = receiverCallSites(file);
  if (sites.size === 0) return;
  for (const call of root.descendantsOfType('call_expression')) {
    const producer = indexedProducer(
      call.childForFieldName('function')?.childForFieldName('operand') ?? null,
    );
    if (!producer) continue;
    const { node, indexDepth, member, receiver } = producer;
    if (
      !indexDepth &&
      receiver &&
      (receiver.type !== 'identifier' || !namespaces.has(receiver.text))
    )
      continue;
    const outerRange = syntheticCapture('', call, '').range;
    const site = sites.get(sourceRangeKey(outerRange));
    if (site)
      producers.set(site, {
        name: member.text,
        range: syntheticCapture('', node, '').range,
        projectIndexedResult: (result) => projectGoIndexedResult(result, indexDepth),
      });
  }
}

export function goReceiverCallSite(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ProducingCall | undefined {
  const producer = producers.get(site);
  const receiver = site.explicitReceiver?.name;
  if (!producer || !receiver) return producer;
  // A local function value has a signature even when no function declaration
  // is selectable. Its invocation fact belongs only to this occurrence.
  const scope = scopes.scopeTree.getScope(site.inScope);
  if (scope && typeBindingTakeoverAt(scope, receiver, site.atRange)?.type) return undefined;
  return producer;
}
