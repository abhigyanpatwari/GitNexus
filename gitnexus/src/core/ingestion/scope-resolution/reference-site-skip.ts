import type { ReferenceSite } from 'gitnexus-shared';

type Site = Pick<ReferenceSite, 'atRange' | 'kind'>;

/** A producer, a property read and a call can all begin at the same column. */
export function rejectedIndexSiteKey(startKey: string, site: Site): string {
  return `${startKey}:${site.atRange.endLine}:${site.atRange.endCol}:${site.kind}`;
}

export function skipsReferenceSite(
  handled: ReadonlySet<string> | undefined,
  startKey: string,
  site: Site,
): boolean {
  if (!handled) return false;
  return handled.has(startKey) || handled.has(rejectedIndexSiteKey(startKey, site));
}
