import type { ReferenceSite } from 'gitnexus-shared';

type Site = Pick<ReferenceSite, 'atRange' | 'kind'>;

// Only sets created here are known to contain start keys alone. Ordinary
// sets and copies may already contain range-specific rejections.
const startsOnly = new WeakSet<ReadonlySet<string>>();

export function fromInheritanceSites(sites: ReadonlySet<string>): Set<string> {
  const handled = new Set(sites);
  startsOnly.add(handled);
  return handled;
}

/** A producer, a property read and a call can all begin at the same column. */
function rejectedIndexSiteKey(startKey: string, site: Site): string {
  return `${startKey}:${site.atRange.endLine}:${site.atRange.endCol}:${site.kind}`;
}

export function rejectIndexSite(handled: Set<string>, startKey: string, site: Site): void {
  startsOnly.delete(handled);
  handled.add(rejectedIndexSiteKey(startKey, site));
}

export function skipsReferenceSite(
  handled: ReadonlySet<string> | undefined,
  startKey: string,
  site: Site,
): boolean {
  if (!handled) return false;
  return (
    handled.has(startKey) ||
    (!startsOnly.has(handled) && handled.has(rejectedIndexSiteKey(startKey, site)))
  );
}
