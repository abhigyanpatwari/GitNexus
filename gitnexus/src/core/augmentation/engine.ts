/**
 * Augmentation Engine
 *
 * Lightweight, fast-path enrichment of search patterns with knowledge graph context.
 * Designed to be called from platform hooks (Claude Code PreToolUse, Cursor postToolUse)
 * when an agent runs grep/glob/read/search.
 *
 * Performance target: <500ms cold start, <200ms warm.
 *
 * Design decisions:
 * - Uses only BM25 search (no semantic/embedding) for speed
 * - Clusters used internally for ranking, NEVER in output
 * - Output is pure relationships: callers, callees, process participation
 * - Graceful failure: any error → return empty string
 */

import { resolveGraphPath } from '../../storage/shared-store.js';
import path from 'path';
import { listRegisteredRepos } from '../../storage/repo-manager.js';
import {
  requireRegisteredStoragePath,
  STATUS_STORAGE_REQUIREMENTS,
} from '../../storage/storage-resolver.js';
import { BRANCHES_DIR, branchSlug } from '../../storage/branch-index.js';
import { getCurrentBranch } from '../../storage/git.js';
import { escapeCypherString } from 'gitnexus-shared';

/**
 * Find the best matching repo for a given working directory.
 * Matches by checking if cwd is within the repo's path.
 */
async function findRepoForCwd(cwd: string): Promise<{
  name: string;
  storagePath: string;
  lbugPath: string;
} | null> {
  try {
    const entries = await listRegisteredRepos({ validate: true });
    const resolved = path.resolve(cwd);

    // Normalize to lowercase on Windows (drive letters can differ: D: vs d:)
    const isWindows = process.platform === 'win32';
    const normalizedCwd = isWindows ? resolved.toLowerCase() : resolved;
    const sep = path.sep;

    // Find the LONGEST matching repo path (most specific match wins)
    let bestMatch: (typeof entries)[0] | null = null;
    let bestLen = 0;

    for (const entry of entries) {
      const repoResolved = path.resolve(entry.path);
      const normalizedRepo = isWindows ? repoResolved.toLowerCase() : repoResolved;

      // Exact path, or cwd inside the repo at a separator boundary.
      // Parent-directory invocation must not attach to a nested registered checkout.
      let matched = false;
      if (normalizedCwd === normalizedRepo) {
        matched = true;
      } else {
        const repoPrefix = normalizedRepo.endsWith(sep) ? normalizedRepo : normalizedRepo + sep;
        if (normalizedCwd.startsWith(repoPrefix)) {
          matched = true;
        }
      }

      if (matched && normalizedRepo.length > bestLen) {
        bestMatch = entry;
        bestLen = normalizedRepo.length;
      }
    }

    if (!bestMatch) return null;

    const storagePath = await requireRegisteredStoragePath(bestMatch, STATUS_STORAGE_REQUIREMENTS);
    const branch = getCurrentBranch(bestMatch.path);
    const branchIsIndexed =
      Boolean(branch) &&
      Array.isArray(bestMatch.branches) &&
      bestMatch.branches.some((summary) => summary.branch === branch);
    const indexDir =
      branchIsIndexed && branch
        ? path.join(storagePath, BRANCHES_DIR, branchSlug(branch))
        : storagePath;
    return {
      name: bestMatch.name,
      storagePath,
      lbugPath: resolveGraphPath(indexDir),
    };
  } catch {
    return null;
  }
}

/** Most search patterns one augment call reads, as from `rg -e A -e B -e C` or `rg 'A|B|C'`. */
const MAX_AUGMENT_PATTERNS = 3;
/** Symbols several patterns share, so the hook stays within its time limit. */
const MAX_AUGMENT_SYMBOLS = 6;

/** One name with only anchors, a group, a `\.` or a call around it: `^foo`, `\bfoo\b`, `\.foo\(`. */
const NAME_PATTERN =
  /^(?:\^|\\[b<.s][*+]?|\((?:\?:)?)*(\$?[\p{L}\p{N}_]+)(?:[$()]|\\[b>s()][*+]?)*$/u;

/**
 * The names a regex searches for: `foo\(` gives `foo`, and `Foo|Bar` gives both.
 * `\|` counts as an alternative too, as in `grep 'Foo\|Bar'`.
 * Graph lookups compare text, so the regex itself would match no symbol.
 * Any other pattern (a phrase, a path, `handle.*Request`) stays as it is.
 */
function namesInPattern(pattern: string): string[] {
  const names = pattern.split(/\\?\|/).map((part) => NAME_PATTERN.exec(part)?.[1]);
  return names.every((name) => name !== undefined) ? names : [pattern];
}

/**
 * Augment one or more search patterns with knowledge graph context.
 *
 * 1. BM25 search for each pattern
 * 2. For top matches, fetch callers/callees/processes
 * 3. Rank by internal cluster cohesion (not exposed)
 * 4. Format as structured text block
 *
 * Several patterns come from one search with alternatives
 * (`rg -e FooService -e BarService` or `rg 'FooService|BarService'`); each gets
 * its own lookup, and they share the symbol budget so the hook stays within its
 * time limit.
 *
 * Returns empty string on any error (graceful failure).
 */
export async function augment(patterns: string | readonly string[], cwd?: string): Promise<string> {
  const searches = (typeof patterns === 'string' ? [patterns] : (patterns ?? []))
    .filter((pattern) => typeof pattern === 'string')
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length >= 3)
    .slice(0, MAX_AUGMENT_PATTERNS);
  if (searches.length === 0) return '';

  const workDir = cwd || process.cwd();

  try {
    const repo = await findRepoForCwd(workDir);
    if (!repo) return '';

    // Lazy-load lbug adapter (skip unnecessary init)
    const { initLbug, executeQuery, isLbugReady } = await import('../lbug/pool-adapter.js');
    const { searchFTSFromLbug } = await import('../search/bm25-index.js');

    const repoId = repo.name.toLowerCase();

    // Init LadybugDB if not already
    if (!isLbugReady(repoId)) {
      await initLbug(repoId, repo.lbugPath);
    }

    type SymbolMatch = {
      nodeId: string;
      name: string;
      type: string;
      filePath: string;
      score: number;
    };

    // The first `limit` symbols of one pattern, in BM25 file order. The file
    // loop stops once it has them, since later files only add symbols past it.
    const findSymbols = async (pattern: string, limit: number): Promise<SymbolMatch[]> => {
      // BM25 can match individual words. Match graph symbols against the whole pattern.
      const escapedName = escapeCypherString(pattern);
      // Step 1: BM25 search (fast, no embeddings)
      const { results: bm25Results } = await searchFTSFromLbug(pattern, 10, repoId);

      // Step 2: Map BM25 file results to symbols
      const symbolMatches: SymbolMatch[] = [];

      for (const result of bm25Results.slice(0, 5)) {
        if (symbolMatches.length >= limit) break;
        const escaped = escapeCypherString(result.filePath);
        try {
          const symbols = await executeQuery(
            repoId,
            `
          MATCH (n) WHERE n.filePath = '${escaped}'
          AND n.name CONTAINS '${escapedName}'
          RETURN n.id AS id, n.name AS name, labels(n) AS type, n.filePath AS filePath
          ORDER BY id
          LIMIT 3
        `,
          );
          for (const sym of symbols) {
            symbolMatches.push({
              nodeId: sym.id || sym[0],
              name: sym.name || sym[1],
              type: sym.type || sym[2],
              filePath: sym.filePath || sym[3],
              score: result.score,
            });
          }
        } catch {
          /* skip */
        }
      }

      // FTS ranks files by mentions, so a widely referenced symbol's definition
      // may not be present in the top file results. Fall back to graph names
      // whenever those files produce no symbol match, regardless of FTS health.
      if (symbolMatches.length === 0) {
        const fallbackRows = await executeQuery(
          repoId,
          `
        MATCH (n)
        WHERE n.name CONTAINS '${escapedName}'
        RETURN n.id AS id, n.name AS name, labels(n) AS type, n.filePath AS filePath,
          CASE WHEN n.name = '${escapedName}' THEN 0 ELSE 1 END AS exactRank
        ORDER BY exactRank, id
        LIMIT 5
      `,
        ).catch(() => []);
        for (const sym of fallbackRows) {
          symbolMatches.push({
            nodeId: sym.id || sym[0],
            name: sym.name || sym[1],
            type: sym.type || sym[2],
            filePath: sym.filePath || sym[3],
            score: 1.0,
          });
        }
      }

      return symbolMatches.slice(0, limit);
    };

    // A symbol with exactly this name wins: a literal search can look for `id$`.
    const isSymbolName = async (pattern: string): Promise<boolean> => {
      const rows = await executeQuery(
        repoId,
        `MATCH (n) WHERE n.name = '${escapeCypherString(pattern)}' RETURN n.id AS id LIMIT 1`,
      ).catch(() => []);
      return rows.length > 0;
    };
    const alternatives: string[][] = [];
    for (const pattern of searches) {
      const inPattern = namesInPattern(pattern);
      const isName = inPattern[0] === pattern || (await isSymbolName(pattern));
      const readable = isName ? [] : inPattern.filter((name) => name.length >= 3);
      // Without a name to look up, the text itself can be part of one: `id$` in `id$Proxy`.
      alternatives.push(readable.length > 0 ? readable : [pattern]);
    }
    // One name of each pattern in turn, so a long `A|B|C` leaves room for the next `-e`.
    const names = new Set<string>();
    for (let i = 0; alternatives.some((list) => i < list.length); i++) {
      for (const list of alternatives) if (i < list.length) names.add(list[i]);
    }
    const lookups = [...names].slice(0, MAX_AUGMENT_PATTERNS);

    // One pattern keeps its top 5 symbols; several share MAX_AUGMENT_SYMBOLS.
    const perPattern = lookups.length === 1 ? 5 : Math.floor(MAX_AUGMENT_SYMBOLS / lookups.length);
    const symbolMatches: SymbolMatch[] = [];
    for (const pattern of lookups) {
      symbolMatches.push(...(await findSymbols(pattern, perPattern)));
    }

    if (symbolMatches.length === 0) return '';

    // Step 3: Batch-fetch callers/callees/processes/cohesion for top matches
    // Uses batched WHERE n.id IN [...] queries instead of per-symbol queries
    const uniqueSymbols = symbolMatches.filter(
      (sym, i, arr) => arr.findIndex((s) => s.nodeId === sym.nodeId) === i,
    );

    if (uniqueSymbols.length === 0) return '';

    const idList = uniqueSymbols.map((s) => `'${escapeCypherString(s.nodeId)}'`).join(', ');

    // Callers/callees are windowed PER SYMBOL, not out of one shared budget.
    // A single `n.id IN [...] ... ORDER BY targetId LIMIT 15` sorts by the very
    // column the rows are grouped by, which turns the cap into a single-bucket
    // prefix: the alphabetically-first target takes every row (the hottest
    // symbol in this repo's own index has 2163 callers) and the other four
    // render with no callers at all. Raising the cap does not bound that, and
    // ordering caller-major only moves the bucket. A per-target window is not
    // expressible in one statement either — LadybugDB does not preserve a
    // per-branch ORDER BY through UNION ALL — so fan out one bounded query per
    // symbol (#2787).
    //
    // `id STARTS WITH 'File:'` sorts container nodes last: node ids are
    // `Label:path:name`, so a bare `ORDER BY id` puts `File:` ahead of
    // `Function:`/`Method:` and the "Called by" line renders bare filenames
    // instead of the calling symbols the hint exists to name.
    const NEIGHBOUR_CAP = 3;
    const neighbourNames = async (nodeId: string, incoming: boolean): Promise<string[]> => {
      const edge = incoming
        ? `(other)-[:CodeRelation {type: 'CALLS'}]->(n)`
        : `(n)-[:CodeRelation {type: 'CALLS'}]->(other)`;
      const rows = await executeQuery(
        repoId,
        `
        MATCH ${edge}
        WHERE n.id = '${escapeCypherString(nodeId)}'
        RETURN other.name AS name
        ORDER BY other.id STARTS WITH 'File:', other.id
        LIMIT ${NEIGHBOUR_CAP}
      `,
      ).catch(() => []);
      const names: string[] = [];
      for (const r of rows) {
        const name = r.name || r[0];
        if (name) names.push(name);
      }
      return names;
    };

    // Keyed by nodeId, like the process/cohesion enrichments below — positional
    // arrays would put two lookup disciplines in one object literal and make
    // "stays index-aligned with uniqueSymbols" an unenforced invariant.
    const neighbourMap = async (incoming: boolean): Promise<Map<string, string[]>> =>
      new Map(
        await Promise.all(
          uniqueSymbols.map(
            async (s) => [s.nodeId, await neighbourNames(s.nodeId, incoming)] as const,
          ),
        ),
      );

    // Batch fetch processes
    const fetchProcesses = async (): Promise<Map<string, string[]>> => {
      const byNode = new Map<string, string[]>();
      try {
        const rows = await executeQuery(
          repoId,
          `
        MATCH (n)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
        WHERE n.id IN [${idList}]
        RETURN n.id AS nodeId, p.heuristicLabel AS label, r.step AS step, p.stepCount AS stepCount
      `,
        );
        for (const r of rows) {
          const nid = r.nodeId || r[0];
          const label = r.label || r[1];
          const step = r.step || r[2];
          const stepCount = r.stepCount || r[3];
          if (nid && label) {
            if (!byNode.has(nid)) byNode.set(nid, []);
            byNode.get(nid)!.push(`${label} (step ${step}/${stepCount})`);
          }
        }
      } catch {
        /* skip */
      }
      return byNode;
    };

    // Batch fetch cohesion
    const fetchCohesion = async (): Promise<Map<string, number>> => {
      const byNode = new Map<string, number>();
      try {
        const rows = await executeQuery(
          repoId,
          `
        MATCH (n)-[:CodeRelation {type: 'MEMBER_OF'}]->(c:Community)
        WHERE n.id IN [${idList}]
        RETURN n.id AS nodeId, c.cohesion AS cohesion
      `,
        );
        for (const r of rows) {
          const nid = r.nodeId || r[0];
          const coh = r.cohesion ?? r[1] ?? 0;
          if (nid) byNode.set(nid, coh);
        }
      } catch {
        /* skip */
      }
      return byNode;
    };

    // One wave, not three. `augment` runs from the Claude Code PreToolUse hook
    // in a cold process against a <500ms budget, so nothing amortizes — and the
    // process/cohesion queries depend only on `idList`, never on the neighbour
    // results, so serializing them behind the fan-out bought nothing. Each query
    // keeps its own try/catch, so one failing still degrades to an empty map
    // instead of taking the others down.
    const [callerMap, calleeMap, processesMap, cohesionMap] = await Promise.all([
      neighbourMap(true),
      neighbourMap(false),
      fetchProcesses(),
      fetchCohesion(),
    ]);

    // Assemble enriched results
    const enriched: Array<{
      name: string;
      filePath: string;
      callers: string[];
      callees: string[];
      processes: string[];
      cohesion: number;
    }> = [];

    for (const sym of uniqueSymbols) {
      enriched.push({
        name: sym.name,
        filePath: sym.filePath,
        callers: callerMap.get(sym.nodeId) || [],
        callees: calleeMap.get(sym.nodeId) || [],
        processes: processesMap.get(sym.nodeId) || [],
        cohesion: cohesionMap.get(sym.nodeId) || 0,
      });
    }

    if (enriched.length === 0) return '';

    // Step 4: Rank by cohesion (internal signal) and format
    enriched.sort((a, b) => b.cohesion - a.cohesion);

    const lines: string[] = [`[GitNexus] ${enriched.length} related symbols found:`, ''];

    for (const item of enriched) {
      lines.push(`${item.name} (${item.filePath})`);
      if (item.callers.length > 0) {
        lines.push(`  Called by: ${item.callers.join(', ')}`);
      }
      if (item.callees.length > 0) {
        lines.push(`  Calls: ${item.callees.join(', ')}`);
      }
      if (item.processes.length > 0) {
        lines.push(`  Flows: ${item.processes.join(', ')}`);
      }
      lines.push('');
    }

    return lines.join('\n').trim();
  } catch {
    // Graceful failure — never break the original tool
    return '';
  }
}
