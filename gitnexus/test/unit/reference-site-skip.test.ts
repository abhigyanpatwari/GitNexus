import { expect, it } from 'vitest';
import {
  fromInheritanceSites,
  rejectIndexSite,
  skipsReferenceSite,
} from '../../src/core/ingestion/scope-resolution/reference-site-skip.js';

const start = 'src/app:2:4';
const atRange = { startLine: 2, startCol: 4, endLine: 2, endCol: 12 };
const read = { atRange, kind: 'read' } as const;

it('keeps inheritance and ordinary start keys broad after an index rejection', () => {
  const inherited = new Set(['base:1:0']);
  const handled = fromInheritanceSites(inherited);
  expect(skipsReferenceSite(handled, 'base:1:0', read)).toBe(true);
  expect(skipsReferenceSite(handled, start, read)).toBe(false);
  rejectIndexSite(handled, start, read);
  expect(skipsReferenceSite(handled, 'base:1:0', read)).toBe(true);
  handled.add(start);
  expect(skipsReferenceSite(handled, start, { atRange, kind: 'call' })).toBe(true);
  expect(inherited.size).toBe(1);
});

it('matches rejections by range and kind in the original set, copies and plain sets', () => {
  const handled = fromInheritanceSites(new Set());
  rejectIndexSite(handled, start, read);
  for (const sites of [handled, new Set(handled), new Set([`${start}:2:12:read`])]) {
    expect(skipsReferenceSite(sites, start, read)).toBe(true);
    expect(skipsReferenceSite(sites, start, { atRange, kind: 'call' })).toBe(false);
    expect(skipsReferenceSite(sites, start, { ...read, atRange: { ...atRange, endCol: 13 } })).toBe(
      false,
    );
    expect(skipsReferenceSite(sites, start, { ...read, atRange: { ...atRange, endLine: 3 } })).toBe(
      false,
    );
  }
});
