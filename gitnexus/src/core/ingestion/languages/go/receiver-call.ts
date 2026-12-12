import type { ParsedFile, Range, ReferenceSite } from 'gitnexus-shared';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

interface ProducingCall {
  readonly name: string;
  readonly range: Range;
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

/** Remember the call expression that supplies the receiver of pkg.make().Use().
 * A method named make elsewhere in the package cannot supply its result. */
export function recordGoReceiverCalls(
  file: ParsedFile,
  root: SyntaxNode,
  namespaces: ReadonlySet<string>,
): void {
  if (namespaces.size === 0) return;
  const sites = receiverCallSites(file);
  if (sites.size === 0) return;
  for (const call of root.descendantsOfType('call_expression')) {
    const inner = call.childForFieldName('function')?.childForFieldName('operand');
    if (inner?.type !== 'call_expression') continue;
    // A single type argument in Make[T]() parses as indexing the package selector.
    const fn = inner.childForFieldName('function');
    const callee = fn?.type === 'index_expression' ? fn.childForFieldName('operand') : fn;
    if (callee?.type !== 'selector_expression') continue;
    const ns = callee?.childForFieldName('operand');
    const member = callee?.childForFieldName('field');
    if (ns?.type !== 'identifier' || !namespaces.has(ns.text) || !member) continue;
    const outerRange = syntheticCapture('', call, '').range;
    const site = sites.get(sourceRangeKey(outerRange));
    if (site)
      producers.set(site, { name: member.text, range: syntheticCapture('', inner, '').range });
  }
}

export function goReceiverCallSite(site: ReferenceSite): ProducingCall | undefined {
  return producers.get(site);
}
