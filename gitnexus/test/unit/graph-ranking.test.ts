import { describe, it, vi, expect } from 'vitest';
import { evaluate } from '../../bench/graph-ranking/rules.js';

const db = 'selected/branches/topic/lbug';
const direct = ['crawl', 'feed', 'third', 'fourth', 'fifth'];
const base = { base: true, imports: false };
const imports = { base: false, imports: true };
const both = { base: true, imports: true };
const fixture = {
  query: 'spider parse callback',
  direct,
  lexical: [...direct, 'spider', 'unrelated', 'root', 'parseCallback', 'alias', 'util', 'barrel'],
  entries: ['root'],
};
const children = [
  { source: 'crawl', target: 'spider', baseId: 'shared' },
  { source: 'feed', target: 'spider', baseId: 'shared' },
  { source: 'feed', target: 'unrelated', baseId: 'other' },
];
const links = [
  { source: 'root', target: 'util' },
  { source: 'root', target: 'parseCallback' },
  { source: 'root', target: 'barrel' },
  { source: 'barrel', target: 'spider' },
];

describe('shared base experiment', () => {
  it('requires two distinct derived files and preserves the strongest direct hit', async () => {
    const lookup = vi.fn().mockResolvedValue(children);
    expect(await evaluate(db, fixture, base, lookup)).toEqual([
      'crawl',
      'spider',
      'feed',
      'third',
      'fourth',
    ]);
    expect(lookup).toHaveBeenCalledWith(db, expect.stringContaining('EXTENDS'), {
      paths: fixture.lexical,
    });
    lookup.mockResolvedValue([children[0], children[0], children[2]]);
    expect(await evaluate(db, fixture, base, lookup)).toEqual(direct);
  });
  it('keeps different base identities in the same file separate', async () => {
    const lookup = vi.fn().mockResolvedValue([children[0], { ...children[1], baseId: 'another' }]);
    expect(await evaluate(db, fixture, base, lookup)).toEqual(direct);
  });
  it('does not displace an explicitly requested derived implementation', async () => {
    const derived = {
      ...fixture,
      query: 'crawl parse callback',
      direct: ['top', 'second', 'third', 'fourth', 'crawl'],
    };
    expect(await evaluate(db, derived, base, async () => children)).toEqual(derived.direct);
  });
  it('excludes an unrelated or out-of-window base', async () => {
    const lexical = [...direct, ...Array.from({ length: 45 }, (_, i) => String(i)), 'spider'];
    const lookup = vi.fn().mockResolvedValue(children);
    expect(await evaluate(db, { ...fixture, lexical }, base, lookup)).toEqual(direct);
    expect(lookup.mock.calls[0][2].paths).toHaveLength(50);
  });
});

describe('entry imports experiment', () => {
  it.each([
    ['XMLFeedSpider parse_node', 'spiders/feed.py'],
    ['run test suite', 'src/foo.test.ts'],
  ])('matches imports by complete filename terms for %s', async (query, target) => {
    const search = { ...fixture, query, lexical: [...fixture.lexical, target] };
    const result = await evaluate(db, search, imports, async () => [{ source: 'root', target }]);
    expect(result[3]).toBe(target);
  });

  it.each([
    ['XMLFeedSpider parse_node', 'spiders/feed.py', true],
    ['foo test suite', 'src/foo.test.ts', true],
    ['foo source code', 'src/foo.test.ts', false],
  ] as const)('protects only a fully matched stem for %s', async (query, target, protectedHit) => {
    const search = { ...fixture, query, direct: [...direct.slice(0, 4), target] };
    const result = await evaluate(db, search, base, async () => children);
    expect(result.includes(target)).toBe(protectedHit);
  });

  it('uses resolved paths including aliased imports and ignores helpers and re-export hops', async () => {
    const lookup = vi.fn().mockResolvedValue(links);
    expect(await evaluate(db, fixture, imports, lookup)).toEqual([
      'crawl',
      'feed',
      'third',
      'parseCallback',
      'fourth',
    ]);
    expect(lookup).toHaveBeenCalledWith(db, expect.stringContaining('IMPORTS'), {
      roots: ['root'],
      paths: fixture.lexical,
    });
  });
  it('reserves three direct results and uses no more than two linked targets', async () => {
    const edges = ['parseCallback', 'spider', 'callback'].map((target) => ({
      source: 'root',
      target,
    }));
    expect(
      await evaluate(
        db,
        { ...fixture, lexical: [...fixture.lexical, 'callback'] },
        imports,
        async () => edges,
      ),
    ).toEqual(['crawl', 'feed', 'third', 'spider', 'parseCallback']);
  });
  it.each([['root', 'alias'], ['elsewhere'], []])(
    'requires one matching root (%s)',
    async (...entries: string[]) => {
      const lookup = vi.fn();
      expect(await evaluate(db, { ...fixture, entries }, imports, lookup)).toEqual(direct);
      expect(lookup).not.toHaveBeenCalled();
    },
  );
  it('skips short queries, unrelated roots and absent links', async () => {
    const lookup = vi.fn().mockResolvedValue([{ source: 'elsewhere', target: 'spider' }]);
    expect(await evaluate(db, { ...fixture, query: 'parse' }, imports, lookup)).toEqual(direct);
    expect(lookup).not.toHaveBeenCalled();
    expect(await evaluate(db, fixture, imports, lookup)).toEqual(direct);
    expect(await evaluate(db, fixture, both, async () => [])).toEqual(direct);
  });
  it('applies both rules in the same pinned database, reverting on overflow or failure', async () => {
    const lookup = vi.fn().mockResolvedValueOnce(children).mockResolvedValueOnce(links);
    expect(await evaluate(db, fixture, both, lookup)).toEqual([
      'crawl',
      'spider',
      'feed',
      'parseCallback',
      'third',
    ]);
    for (const [selected, statement] of lookup.mock.calls) {
      expect(selected).toBe(db);
      expect(statement).toContain('LIMIT 101');
    }
    lookup.mockResolvedValueOnce(children).mockRejectedValueOnce(new Error('lookup failed'));
    expect(await evaluate(db, fixture, both, lookup)).toEqual(direct);
    lookup.mockResolvedValue(Array(101).fill(links[0]));
    expect(await evaluate(db, fixture, imports, lookup)).toEqual(direct);
    expect(await evaluate(db, fixture, base, lookup)).toEqual(direct);
    expect(await evaluate('', fixture, both, lookup)).toEqual(direct);
  });
});
