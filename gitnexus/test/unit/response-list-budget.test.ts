import { describe, expect, it } from 'vitest';
import { McpBudgetExceededError } from '../../src/mcp/output-budget.js';
import { fitListsToTokenBudget, trimmedView } from '../../src/mcp/response-list-budget.js';

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
/** The fitted result is the input plus `trimmedForBudget`, which T can't express. */
const fit = (tool: 'query' | 'context', result: unknown, maxTokens: number, reservedBytes = 0) =>
  fitListsToTokenBudget(tool, result as Record<string, unknown>, maxTokens, reservedBytes);
const refs = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({ uid: `Function:src/${prefix}${i}.ts:${prefix}${i}` }));

const context = {
  status: 'found',
  symbol: { uid: 'Function:src/a.ts:a', name: 'a' },
  epistemic: 'lower-bound',
  incoming: { calls: refs('caller', 30), imports: refs('importer', 3) },
  outgoing: { calls: refs('callee', 20) },
  chain: [{ depth: 1, upstream: refs('up', 15), downstream: refs('down', 15) }],
  staleness: { status: 'current' },
};

describe('fitListsToTokenBudget', () => {
  it('returns the same object when there is no budget or it already fits', () => {
    expect(fitListsToTokenBudget('context', context, undefined)).toBe(context);
    expect(fitListsToTokenBudget('context', context, bytes(context))).toBe(context);
  });

  it('passes through non-object results and backend errors', () => {
    expect(fitListsToTokenBudget('query', 'plain text', 1)).toBe('plain text');
    const error = { error: 'x'.repeat(500) };
    expect(fitListsToTokenBudget('query', error, 1)).toBe(error);
  });

  it('trims the flat results of an @group query', () => {
    const group = {
      group: 'g',
      query: 'auth',
      results: Array.from({ length: 50 }, (_, i) => ({ id: `Process:p${i}`, _repo: 'r' })),
      per_repo: [{ repo: 'r', count: 50 }],
    };
    const fitted = fit('query', group, 120);
    expect(bytes(fitted)).toBeLessThanOrEqual(120 * 4);
    expect(fitted.results.length).toBeGreaterThan(0);
    expect(fitted.results.length).toBeLessThan(50);
    expect(fitted.per_repo).toEqual(group.per_repo);
    expect(fitted.trimmedForBudget.lists.results).toEqual({
      shown: fitted.results.length,
      total: 50,
    });
  });

  it.each(['processes', 'results'])(
    'trims routes and chain inside query flow cards under %s',
    (key) => {
      const cards = Array.from({ length: 6 }, (_, i) => ({
        id: `proc_${i}`,
        name: `Flow ${i}`,
        routes: Array.from({ length: 8 }, (_, j) => ({ url: `/api/${i}/${j}` })),
        chain: [1, 2].map((depth) => ({
          depth,
          upstream: refs(`up${i}-${depth}-`, 12),
          downstream: refs(`down${i}-${depth}-`, 12),
        })),
      }));
      const fitted = fit('query', { [key]: cards, staleness: { status: 'current' } }, 700);
      const kept = fitted[key].length;

      expect(bytes(fitted)).toBeLessThanOrEqual(700 * 4);
      expect(kept).toBeGreaterThan(0);
      expect(kept).toBeLessThan(cards.length);
      fitted[key].forEach((card: (typeof cards)[number], i: number) => {
        expect(card.id).toBe(cards[i].id);
        expect(card.routes).toEqual(cards[i].routes.slice(0, kept));
        expect(card.chain).toHaveLength(Math.min(kept, 2));
        expect(card.chain[0].upstream).toEqual(cards[i].chain[0].upstream.slice(0, kept));
      });
      expect(fitted.trimmedForBudget.lists[`${key}[0].chain[0].downstream`]).toEqual({
        shown: kept,
        total: 12,
      });
      expect(fitted.trimmedForBudget.lists).not.toHaveProperty(`${key}[${kept}].routes`);
    },
  );

  it('trims @group context members and the lists inside each member', () => {
    const member = (repo: string) => ({
      repoPath: repo,
      registryName: repo,
      payload: {
        status: 'found',
        symbol: { uid: `Function:${repo}/auth.ts:auth`, name: 'auth' },
        incoming: { calls: refs(`${repo}-caller`, 20) },
      },
    });
    const group = {
      group: 'g',
      target: 'auth',
      results: ['app', 'api', 'web', 'cli', 'docs', 'jobs', 'sdk', 'ops'].map(member),
    };
    const fitted = fit('context', group, 400);
    const kept = fitted.results.length;

    expect(bytes(fitted)).toBeLessThanOrEqual(400 * 4);
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(8);
    expect(fitted.group).toBe('g');
    fitted.results.forEach((m: ReturnType<typeof member>, i: number) => {
      expect(m.repoPath).toBe(group.results[i].repoPath);
      expect(m.payload.symbol).toEqual(group.results[i].payload.symbol);
      expect(m.payload.incoming.calls).toEqual(
        group.results[i].payload.incoming.calls.slice(0, kept),
      );
    });
    // Members that were dropped are covered by the `results` entry alone.
    expect(fitted.trimmedForBudget.lists).toEqual({
      results: { shown: kept, total: 8 },
      ...Object.fromEntries(
        Array.from({ length: kept }, (_, i) => [
          `results[${i}].payload.incoming.calls`,
          { shown: kept, total: 20 },
        ]),
      ),
    });
  });

  it('still finds a larger prefix when completing short lists drops their report entries', () => {
    // Showing 3 items completes the three short lists, which removes their
    // `trimmedForBudget` entries, so a larger prefix fits where a smaller one does not.
    const short = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({ uid: `${prefix}${i}` }));
    const mixed = {
      incoming: { a: short('a', 1), b: short('b', 2), c: short('c', 3), d: short('d', 40) },
      staleness: { status: 'current' },
    };
    const fitted = fit('context', mixed, 68);
    expect(bytes(fitted)).toBeLessThanOrEqual(68 * 4);
    expect(fitted.incoming.d).toHaveLength(3);
    expect(fitted.trimmedForBudget.lists).toEqual({ 'incoming.d': { shown: 3, total: 40 } });
  });

  it('keeps the same leading items in every list and the largest prefix that fits', () => {
    const maxTokens = 500;
    const fitted = fit('context', context, maxTokens);
    const kept = fitted.incoming.calls.length;

    expect(bytes(fitted)).toBeLessThanOrEqual(maxTokens * 4);
    expect(kept).toBeGreaterThan(3);
    expect(fitted.incoming.calls).toEqual(context.incoming.calls.slice(0, kept));
    expect(fitted.outgoing.calls).toEqual(context.outgoing.calls.slice(0, kept));
    expect(fitted.chain[0].upstream).toEqual(context.chain[0].upstream.slice(0, kept));
    // Short lists are untouched and not reported.
    expect(fitted.incoming.imports).toEqual(context.incoming.imports);
    expect(fitted.trimmedForBudget.lists).not.toHaveProperty('incoming.imports');
    expect(fitted.trimmedForBudget.lists['incoming.calls']).toEqual({ shown: kept, total: 30 });
    expect(fitted.trimmedForBudget.lists['chain[0].downstream']).toEqual({
      shown: kept,
      total: 15,
    });
    // Everything that is not a list survives as-is.
    expect(fitted.symbol).toEqual(context.symbol);
    expect(fitted.epistemic).toBe('lower-bound');
    expect(fitted.staleness).toEqual(context.staleness);

    // One more item per list, with the same report, would be over budget.
    const longer = (list: unknown[]) => list.slice(0, kept + 1);
    const next = {
      ...context,
      incoming: { calls: longer(context.incoming.calls), imports: context.incoming.imports },
      outgoing: { calls: longer(context.outgoing.calls) },
      chain: [
        {
          ...context.chain[0],
          upstream: longer(context.chain[0].upstream),
          downstream: longer(context.chain[0].downstream),
        },
      ],
      trimmedForBudget: fitted.trimmedForBudget,
    };
    expect(bytes(next)).toBeGreaterThan(maxTokens * 4);
  });

  it('reserves room for text appended after serialization', () => {
    const reserved = 400;
    const fitted = fit('context', context, 500, reserved);
    expect(bytes(fitted) + reserved).toBeLessThanOrEqual(500 * 4);
  });

  it('trims ambiguous candidates', () => {
    const ambiguous = { status: 'ambiguous', candidates: refs('candidate', 50) };
    const fitted = fit('context', ambiguous, 200);
    expect(fitted.candidates.length).toBeLessThan(50);
    expect(fitted.trimmedForBudget.lists.candidates.total).toBe(50);
  });

  it('drops query steps whose flow was trimmed away', () => {
    const query = {
      processes: Array.from({ length: 6 }, (_, i) => ({ id: `p${i}` })),
      process_symbols: Array.from({ length: 24 }, (_, i) => ({
        id: `s${i}`,
        process_id: `p${i % 6}`,
      })),
      definitions: refs('def', 10),
    };
    const fitted = fit('query', query, 120);
    const shown = new Set(fitted.processes.map((p: { id: string }) => p.id));
    expect(shown.size).toBeLessThan(6);
    for (const symbol of fitted.process_symbols) expect(shown.has(symbol.process_id)).toBe(true);
  });

  it('trims the outer chain layers instead of failing when layers are what do not fit', () => {
    const layers = Array.from({ length: 5 }, (_, depth) => ({
      depth: depth + 1,
      upstream: refs(`up${depth}`, 6),
      downstream: refs(`down${depth}`, 6),
    }));
    const deep = { status: 'found', symbol: { uid: 'a' }, chain: layers };
    const fitted = fit('context', deep, 250);
    expect(fitted.chain.length).toBeGreaterThan(0);
    expect(fitted.chain.length).toBeLessThan(5);
    expect(fitted.trimmedForBudget.lists.chain).toEqual({ shown: fitted.chain.length, total: 5 });
    // Lists inside dropped layers are not reported separately.
    const layerIndexes = Object.keys(fitted.trimmedForBudget.lists).flatMap((k) => {
      const layer = /^chain\[(\d+)\]/.exec(k);
      return layer ? [Number(layer[1])] : [];
    });
    expect(new Set(layerIndexes)).toEqual(new Set(fitted.chain.map((_: unknown, i: number) => i)));
  });

  it('joins query steps to flows on repo and id', () => {
    const query = {
      processes: [
        { id: 'p1', _repo: 'a' },
        { id: 'p1', _repo: 'b' },
      ],
      // The step of the dropped flow (repo b) comes first, so an id-only join keeps it.
      process_symbols: [
        { id: 's2', process_id: 'p1', _repo: 'b' },
        { id: 's1', process_id: 'p1', _repo: 'a' },
      ],
      definitions: refs('def', 20),
    };
    const fitted = fit('query', query, 80);
    expect(fitted.processes).toEqual([{ id: 'p1', _repo: 'a' }]);
    expect(fitted.process_symbols).toEqual([{ id: 's1', process_id: 'p1', _repo: 'a' }]);
  });

  it('keys flows by value, not by default string conversion', () => {
    // Non-string ids must not collapse into one key such as "[object Object]".
    const query = {
      processes: [{ id: { n: 1 } }, { id: { n: 2 } }],
      process_symbols: [
        { id: 's2', process_id: { n: 2 } },
        { id: 's1', process_id: { n: 1 } },
      ],
      definitions: refs('def', 20),
    };
    const fitted = fit('query', query, 75);
    expect(fitted.processes).toEqual([{ id: { n: 1 } }]);
    expect(fitted.process_symbols).toEqual([{ id: 's1', process_id: { n: 1 } }]);
  });

  /** Every budget from 1 token up to the whole result, with the views that fit. */
  const fittedViews = (tool: 'query' | 'context', result: Record<string, unknown>) =>
    Array.from({ length: Math.ceil(bytes(result) / 4) }, (_, i) => i + 1).flatMap((maxTokens) => {
      try {
        return [fit(tool, result, maxTokens)];
      } catch {
        return [];
      }
    });

  /** `symbol_count` of each returned flow must equal its returned rows (query contract). */
  interface FittedQuery {
    processes: { id: unknown; _repo?: unknown; symbol_count?: number }[];
    process_symbols: { process_id?: unknown; _repo?: unknown }[];
  }
  const expectCountsMatchRows = (result: Record<string, unknown>) => {
    const fitted = result as unknown as FittedQuery;
    const key = (repo: unknown, id: unknown) => JSON.stringify([repo, id]);
    const rows = new Map<string, number>();
    for (const row of fitted.process_symbols) {
      if (row.process_id === undefined) continue;
      const k = key(row._repo, row.process_id);
      rows.set(k, (rows.get(k) ?? 0) + 1);
    }
    for (const flow of fitted.processes) {
      expect(flow.symbol_count).toBe(rows.get(key(flow._repo, flow.id)) ?? 0);
    }
  };

  it('recomputes symbol_count of kept flows from the rows returned', () => {
    const query = {
      processes: Array.from({ length: 3 }, (_, i) => ({ id: `p${i}`, symbol_count: 4 })),
      process_symbols: [
        ...Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, process_id: `p${i >> 2}` })),
        // A row without a flow belongs to no count.
        { id: 'loose' },
      ],
      definitions: refs('def', 2),
    };
    const views = fittedViews('query', query);
    // Some budgets keep every flow but only part of their rows.
    expect(views.some((v) => v.processes.length === 3 && v.process_symbols.length < 13)).toBe(true);
    for (const view of views) expectCountsMatchRows(view);
  });

  it('counts the rows of same-id flows from different repos separately', () => {
    const query = {
      processes: ['a', 'b'].map((repo) => ({ id: 'p1', _repo: repo, symbol_count: 3 })),
      process_symbols: ['a', 'b'].flatMap((repo) =>
        [0, 1, 2].map((i) => ({ id: `${repo}${i}`, process_id: 'p1', _repo: repo })),
      ),
      definitions: refs('def', 4),
    };
    const views = fittedViews('query', query);
    expect(views.some((v) => v.process_symbols.length < 6)).toBe(true);
    for (const view of views) expectCountsMatchRows(view);
  });

  it('leaves @group symbol_count alone, which counts attaches the result does not list', () => {
    const group = {
      group: 'g',
      results: Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, _repo: 'r', symbol_count: 7 })),
    };
    const fitted = fit('query', group, 120);
    expect(fitted.results.length).toBeLessThan(20);
    for (const flow of fitted.results) expect(flow.symbol_count).toBe(7);
  });

  it.each([
    [
      'context',
      {
        // At 0 items all four lists need a report entry; at 1 item the three
        // one-item lists are complete and their entries, larger than the items,
        // disappear.
        incoming: { a: [{ u: 1 }], b: [{ u: 2 }], c: [{ u: 3 }], d: refs('d', 30) },
        staleness: { status: 'current' },
      },
    ],
    [
      'query',
      {
        processes: [{ id: 'p' }],
        process_symbols: Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, process_id: 'p' })),
        definitions: [{ n: 1 }],
        results: [{ r: 1 }],
      },
    ],
  ] as const)('returns a one-item %s view when the empty view is over budget', (tool, result) => {
    // Smallest budget that holds the one-item view, given that its size
    // includes the `maxTokens` it reports.
    let maxTokens = 1;
    while (bytes(trimmedView(tool, result, 1, maxTokens)) > maxTokens * 4) maxTokens++;
    expect(bytes(result)).toBeGreaterThan(maxTokens * 4);
    expect(bytes(trimmedView(tool, result, 0, maxTokens))).toBeGreaterThan(maxTokens * 4);

    const fitted = fit(tool, result, maxTokens);
    expect(bytes(fitted)).toBeLessThanOrEqual(maxTokens * 4);
    expect(fitted).toEqual(trimmedView(tool, result, 1, maxTokens));
  });

  it('returns the largest view that fits, or throws only when none does', () => {
    // Seeded so a failure reproduces.
    let seed = 2707;
    const random = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const items = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`.repeat(1 + random(3)) }));
    const randomQuery = () => {
      const flows = Array.from({ length: random(5) }, (_, i) => ({
        id: `p${i}`,
        ...(random(2) ? { _repo: `r${random(2)}` } : {}),
      }));
      const rows = flows.flatMap((flow) =>
        Array.from({ length: random(5) }, (_, j) => ({
          id: `${flow.id}s${j}`,
          process_id: flow.id,
          ...(flow._repo ? { _repo: flow._repo } : {}),
        })),
      );
      return {
        processes: flows.map((flow) => ({
          ...flow,
          symbol_count: rows.filter((r) => r.process_id === flow.id && r._repo === flow._repo)
            .length,
          routes: items('route', random(4)),
        })),
        process_symbols: rows,
        definitions: items('def', random(6)),
        staleness: { status: 'current' },
      };
    };
    const randomContext = () => ({
      status: 'found',
      symbol: { uid: 'Function:src/a.ts:a' },
      incoming: Object.fromEntries(
        ['calls', 'imports', 'uses'].map((type) => [type, items(type, random(7))]),
      ),
      chain: Array.from({ length: random(3) }, (_, depth) => ({
        depth: depth + 1,
        upstream: items(`up${depth}`, random(4)),
        downstream: items(`down${depth}`, random(4)),
      })),
      staleness: { status: 'current' },
    });

    /** The longest list anywhere in `value`; no view keeps more items than that. */
    const longestList = (value: unknown): number =>
      Array.isArray(value)
        ? Math.max(value.length, ...value.map(longestList))
        : value !== null && typeof value === 'object'
          ? Math.max(0, ...Object.values(value).map(longestList))
          : 0;

    // Every budget for each input: a wrong answer can hide in a narrow range.
    for (let run = 0; run < 80; run++) {
      const tool = run % 2 ? 'query' : 'context';
      const result: Record<string, unknown> = tool === 'query' ? randomQuery() : randomContext();
      const longest = longestList(result);
      for (let maxTokens = 1; maxTokens <= Math.ceil(bytes(result) / 4); maxTokens++) {
        const label = `run ${run}, ${tool}, maxTokens ${maxTokens}: ${JSON.stringify(result)}`;
        if (bytes(result) <= maxTokens * 4) {
          expect(fit(tool, result, maxTokens), label).toBe(result);
          continue;
        }
        let best = -1;
        for (let n = 0; n <= longest; n++) {
          if (bytes(trimmedView(tool, result, n, maxTokens)) <= maxTokens * 4) best = n;
        }
        if (best < 0) {
          expect(() => fit(tool, result, maxTokens), label).toThrow(McpBudgetExceededError);
          continue;
        }
        const fitted = fit(tool, result, maxTokens);
        expect(fitted, label).toEqual(trimmedView(tool, result, best, maxTokens));
        if (tool === 'query') expectCountsMatchRows(fitted);
      }
    }
  });

  it('throws when the result cannot fit even with every list empty', () => {
    expect(() => fitListsToTokenBudget('context', context, 10)).toThrow(McpBudgetExceededError);
    expect(() => fitListsToTokenBudget('query', { payload: 'x'.repeat(400) }, 10)).toThrow(
      McpBudgetExceededError,
    );
  });
});
