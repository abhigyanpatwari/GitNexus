import path from 'node:path';
import type { LocalBackend } from '../mcp/local/local-backend.js';
import { executeParameterized, pinRepo } from '../core/lbug/pool-adapter.js';
import { searchFTSFromLbug } from '../core/search/bm25-index.js';
import { getFtsDisabledReason } from '../core/search/fts-policy.js';
import { loadMeta } from '../storage/repo-manager.js';
import { rankFiles, stockPointers, type Pointer } from './expanded-files.js';
import { t } from './i18n/index.js';

const byId =
  'MATCH (n) WHERE n.id IN $ids RETURN n.filePath AS filePath, n.name AS name, n.startLine AS startLine ORDER BY n.id LIMIT 150';
const byName =
  'MATCH (n) WHERE n.name IN $names AND n.startLine IS NOT NULL RETURN n.filePath AS filePath, n.name AS name, n.startLine AS startLine ORDER BY n.id LIMIT 64';

export async function supplement(repo: { lbugPath: string }, query: string) {
  const db = repo.lbugPath;
  const release = pinRepo(db);
  try {
    // A pinned branch retains the flat handle's storagePath.
    const meta = await loadMeta(path.dirname(db));
    const hits = await searchFTSFromLbug(
      query,
      50,
      db,
      getFtsDisabledReason(meta?.capabilities?.fts),
    );
    if (!hits.ftsAvailable || hits.nonBenignErrors?.length || hits.missingIndexes?.length) return;
    const lexical = hits.results.slice(0, 50);
    const ids = lexical.flatMap((hit) => hit.nodeIds?.slice(0, 3) ?? []);
    const names = [...new Set(query.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu))].slice(0, 8);
    const symbols: Pointer[] = ids.length ? await executeParameterized(db, byId, { ids }) : [];
    const exact: Pointer[] = names.length ? await executeParameterized(db, byName, { names }) : [];
    return { lexical, symbols, exact };
  } catch {
    // Supplemental reads are optional. Never discard the stock result.
    return undefined;
  } finally {
    release();
  }
}

interface Options {
  repo?: string;
  branch?: string;
  limit?: string;
  context?: string;
  goal?: string;
  content?: boolean;
}

export async function expandedQuery(backend: LocalBackend, query: string, options: Options) {
  const limit = Number(options.limit ?? 5);
  if (
    options.content ||
    options.repo?.startsWith('@') ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 20
  ) {
    return { error: t('tool.query.expandOptions') };
  }
  try {
    const repo = await backend.selectToolRepository(options.repo, options.branch, {
      allowCwdDefault: true,
    });
    const result = await backend.callTool('query', {
      repo: repo.repoPath,
      branch: options.branch,
      search_query: query,
      task_context: options.context,
      goal: options.goal,
    });
    if (result.error) return result;
    const { processes: _, process_symbols, definitions, ...metadata } = result;
    const stock = stockPointers({ process_symbols, definitions });
    const extra = result.partial ? undefined : await supplement(repo, query);
    if (!extra) {
      metadata.partial = true;
      metadata.warning = [metadata.warning, t('tool.query.expandPartial')]
        .filter(Boolean)
        .join(' ');
    }
    const candidates = { stock, ...(extra ?? { lexical: [], symbols: [], exact: [] }) };
    return { ...metadata, files: rankFiles(query, candidates, limit, !!extra) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
