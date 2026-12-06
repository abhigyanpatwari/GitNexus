import { MCP_TOKEN_ESTIMATE_BYTES, McpBudgetExceededError } from './output-budget.js';

/**
 * `maxTokens` for `query` and `context`: trim list items instead of cutting the
 * serialized text, so the JSON stays valid and staleness/identity survive
 * (same contract as impact, #3793). Every list keeps the same number of
 * leading items, and `trimmedForBudget` records shown/total per shortened list.
 */

type Json = Record<string, unknown>;
export type BudgetedListTool = 'query' | 'context';

const QUERY_LISTS = ['processes', 'process_symbols', 'definitions', 'results'];
const CONTEXT_LISTS = ['processes', 'routes', 'typed_properties', 'candidates'];
// Query lists of flow cards; each card may carry `routes` and a context-shaped `chain`.
const QUERY_CARD_LISTS = ['processes', 'results'];

const isRecord = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const byteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

const head = (value: unknown, n: number) => (Array.isArray(value) ? value.slice(0, n) : value);

/** Calls `visit(path, list)` for every list of one context result, with paths under `prefix`. */
function forEachContextList(
  result: Json,
  prefix: string,
  visit: (path: string, list: unknown[]) => void,
) {
  for (const key of CONTEXT_LISTS) {
    if (Array.isArray(result[key])) visit(`${prefix}${key}`, result[key]);
  }
  for (const direction of ['incoming', 'outgoing']) {
    const refs = result[direction];
    if (!isRecord(refs)) continue;
    for (const [type, list] of Object.entries(refs)) {
      if (Array.isArray(list)) visit(`${prefix}${direction}.${type}`, list);
    }
  }
  if (Array.isArray(result.chain)) {
    visit(`${prefix}chain`, result.chain);
    result.chain.forEach((layer, i) => {
      if (!isRecord(layer)) return;
      for (const side of ['upstream', 'downstream']) {
        if (Array.isArray(layer[side])) {
          visit(`${prefix}chain[${i}].${side}`, layer[side] as unknown[]);
        }
      }
    });
  }
}

/** Calls `visit(path, list)` for every trimmable list in the result. */
function forEachList(
  tool: BudgetedListTool,
  result: Json,
  visit: (path: string, list: unknown[]) => void,
) {
  if (tool === 'query') {
    for (const key of QUERY_LISTS) {
      if (Array.isArray(result[key])) visit(key, result[key]);
    }
    for (const key of QUERY_CARD_LISTS) {
      const cards = result[key];
      if (!Array.isArray(cards)) continue;
      cards.forEach((card, i) => {
        if (isRecord(card)) forEachContextList(card, `${key}[${i}].`, visit);
      });
    }
    return;
  }
  forEachContextList(result, '', visit);
  // `@group` context: one context payload per member under `results`.
  if (Array.isArray(result.results)) {
    visit('results', result.results);
    result.results.forEach((member, i) => {
      if (isRecord(member) && isRecord(member.payload)) {
        forEachContextList(member.payload, `results[${i}].payload.`, visit);
      }
    });
  }
}

function cutContext(result: Json, n: number): Json {
  const out: Json = { ...result };
  for (const key of CONTEXT_LISTS) {
    if (key in result) out[key] = head(result[key], n);
  }
  for (const direction of ['incoming', 'outgoing']) {
    const refs = result[direction];
    if (isRecord(refs)) {
      out[direction] = Object.fromEntries(Object.entries(refs).map(([t, l]) => [t, head(l, n)]));
    }
  }
  if (Array.isArray(result.chain)) {
    out.chain = result.chain
      .slice(0, n)
      .map((layer: unknown) =>
        isRecord(layer)
          ? { ...layer, upstream: head(layer.upstream, n), downstream: head(layer.downstream, n) }
          : layer,
      );
  }
  return out;
}

/** Multi-repo results join on (_repo, id); a bare id can collide across repos. */
const flowKey = (repo: unknown, id: unknown) => JSON.stringify([repo, id]);

function trimQueryProcessSymbols(processes: unknown[], processSymbols: unknown[], n: number) {
  const kept = new Set(processes.map((p) => (isRecord(p) ? flowKey(p._repo, p.id) : '')));
  const rows = processSymbols
    .filter(
      (s) => !isRecord(s) || s.process_id === undefined || kept.has(flowKey(s._repo, s.process_id)),
    )
    .slice(0, n);
  const counts = new Map<string, number>();
  for (const s of rows) {
    if (!isRecord(s) || s.process_id === undefined) continue;
    const key = flowKey(s._repo, s.process_id);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return {
    process_symbols: rows,
    processes: processes.map((p) =>
      isRecord(p) && typeof p.symbol_count === 'number'
        ? { ...p, symbol_count: counts.get(flowKey(p._repo, p.id)) ?? 0 }
        : p,
    ),
  };
}

function cutLists(tool: BudgetedListTool, result: Json, n: number): Json {
  if (tool === 'context') {
    const out = cutContext(result, n);
    if (Array.isArray(result.results)) {
      out.results = result.results
        .slice(0, n)
        .map((member: unknown) =>
          isRecord(member) && isRecord(member.payload)
            ? { ...member, payload: cutContext(member.payload, n) }
            : member,
        );
    }
    return out;
  }
  const out: Json = { ...result };
  for (const key of QUERY_LISTS) {
    if (key in result) out[key] = head(result[key], n);
  }
  for (const key of QUERY_CARD_LISTS) {
    const cards = out[key];
    if (Array.isArray(cards)) {
      out[key] = cards.map((card: unknown) => (isRecord(card) ? cutContext(card, n) : card));
    }
  }
  // Don't list steps of a flow that was trimmed away. Steps arrive in ranked-flow
  // order, so the steps kept for `n` flows are a prefix of those kept for `n + 1`.
  if (Array.isArray(out.processes) && Array.isArray(result.process_symbols)) {
    const trimmed = trimQueryProcessSymbols(out.processes, result.process_symbols, n);
    out.process_symbols = trimmed.process_symbols;
    out.processes = trimmed.processes;
  }
  return out;
}

/** True when `path` lies inside an item the cut dropped, e.g. a removed chain layer. */
function insideDroppedItem(path: string, shown: Map<string, number>): boolean {
  for (const item of path.matchAll(/\[(\d+)\]/g)) {
    if (Number(item[1]) >= (shown.get(path.slice(0, item.index)) ?? 0)) return true;
  }
  return false;
}

/** @internal The view that keeps `n` leading items per list; exported for the fitter's tests. */
export function trimmedView(
  tool: BudgetedListTool,
  result: Json,
  n: number,
  maxTokens: number,
): Json {
  const cut = cutLists(tool, result, n);
  const shown = new Map<string, number>();
  forEachList(tool, cut, (path, list) => shown.set(path, list.length));
  const lists: Record<string, { shown: number; total: number }> = {};
  forEachList(tool, result, (path, list) => {
    // Lists inside a dropped item are covered by their container's entry.
    if (insideDroppedItem(path, shown)) return;
    const count = shown.get(path) ?? 0;
    if (count < list.length) lists[path] = { shown: count, total: list.length };
  });
  return { ...cut, trimmedForBudget: { maxTokens, lists } };
}

/**
 * Returns the result unchanged when it fits (or is not a plain object), the
 * largest trimmed view that fits otherwise, and throws McpBudgetExceededError
 * when no trimmed view fits. `reservedBytes` covers the next-step hint.
 */
export function fitListsToTokenBudget<T>(
  tool: BudgetedListTool,
  result: T,
  maxTokens: number | undefined,
  reservedBytes = 0,
): T {
  const input: unknown = result;
  if (maxTokens === undefined || !isRecord(input) || 'error' in input) return result;
  const budget = maxTokens * MCP_TOKEN_ESTIMATE_BYTES - reservedBytes;
  if (byteLength(input) <= budget) return result;

  const lengths = new Set<number>([0]);
  forEachList(tool, input, (_, list) => lengths.add(list.length));
  const fits = (n: number) => byteLength(trimmedView(tool, input, n, maxTokens)) <= budget;
  // Every view holds at least the empty lists and an empty report, so when that
  // floor is over budget nothing fits.
  const floor = { ...cutLists(tool, input, 0), trimmedForBudget: { maxTokens, lists: {} } };
  if (lengths.size === 1 || byteLength(floor) > budget) {
    throw new McpBudgetExceededError(maxTokens);
  }

  // Size grows with `n` except where a list becomes complete and drops its
  // `trimmedForBudget` entry, so a larger view can be smaller than an empty one.
  // Search each stretch between such points, longest first.
  const starts = [...lengths].sort((a, b) => a - b);
  for (let s = starts.length - 1; s >= 0; s--) {
    const end = s + 1 < starts.length ? starts[s + 1] - 1 : starts[s];
    if (!fits(starts[s])) continue;
    let low = starts[s];
    let high = end;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fits(mid)) low = mid;
      else high = mid - 1;
    }
    return trimmedView(tool, input, low, maxTokens) as T;
  }
  throw new McpBudgetExceededError(maxTokens);
}
