import { posix } from 'node:path';
import {
  DEFERRED_IMPORT_REASON_SUFFIX,
  DOCUMENTATION_LINK_REASON,
  GLOBAL_NAME_FALLBACK_REASON,
  TYPE_ONLY_IMPORT_REASON_SUFFIX,
} from '../../core/graph/edge-reasons.js';
import { executeParameterized } from '../../core/lbug/pool-adapter.js';
import { assertQueryIdentity } from '../../core/lbug/query-result-integrity.js';
import { compareCodeUnits, generateId } from '../../lib/utils.js';
import { toDisplayLine } from './line-display.js';

interface CompactFilePointer {
  filePath?: string;
  name?: string;
  startLine?: number;
}

export interface CompactQueryPreview {
  process_symbols?: CompactFilePointer[];
  definitions?: CompactFilePointer[];
  compact_files?: CompactFilePointer[];
  error?: string;
  warning?: string;
  partial?: boolean;
  staleness?: { status: string; hint?: string };
}

interface LexicalHit extends CompactFilePointer {
  nodeId?: string;
  type?: string;
}

const LEXICAL_WINDOW = 60;
const GRAPH_ROW_LIMIT = 65; // The final row signals overflow and invalidates the evidence.
const DIRECT_PREFIX = 3;
const RERANK_LIMIT = 5;

async function sharedBase(
  repoId: string,
  lexical: LexicalHit[],
  reserved: ReadonlyMap<string, CompactFilePointer>,
): Promise<CompactFilePointer | undefined> {
  const classes = lexical.filter((hit) => hit.type === 'Class' && hit.nodeId && hit.filePath);
  if (new Set(classes.map((hit) => hit.filePath)).size < 3) return undefined;

  // Both endpoint classes must be exact lexical hits, even if the formatter
  // would have picked another symbol from the same file.
  // determinism: probe — a full result is discarded, and support is counted as sets.
  const rows = await executeParameterized(
    repoId,
    `
    MATCH (derived:Class)-[:CodeRelation {type: 'EXTENDS'}]->(base:Class)
    WHERE derived.id IN $ids AND base.id IN $ids AND derived.filePath <> base.filePath
    RETURN DISTINCT derived.filePath AS derivedPath, base.id AS baseId
    LIMIT $rowLimit
    `,
    { ids: classes.map((hit) => hit.nodeId), rowLimit: GRAPH_ROW_LIMIT },
  );
  if (rows.length >= GRAPH_ROW_LIMIT) return undefined;

  const derivedFiles = new Map<string, Set<string>>();
  for (const { derivedPath, baseId } of rows) {
    let files = derivedFiles.get(baseId);
    if (!files) derivedFiles.set(baseId, (files = new Set()));
    files.add(derivedPath);
  }

  let candidate: LexicalHit | undefined;
  let mostSupport = 1;
  for (const hit of classes) {
    const support = derivedFiles.get(hit.nodeId)?.size ?? 0;
    if (support > mostSupport && !reserved.has(hit.filePath)) {
      candidate = hit;
      mostSupport = support;
    }
  }
  if (candidate) {
    return {
      filePath: candidate.filePath,
      name: candidate.name,
      startLine: toDisplayLine(candidate.startLine),
    };
  }
}

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu));
}

async function entryImports(
  repoId: string,
  lexical: LexicalHit[],
  query: string,
): Promise<CompactFilePointer[]> {
  const terms = words(query);
  if (terms.size < 3 || query.split(/\s+/, 3).length < 3) return [];

  const files = [...new Set(lexical.flatMap((hit) => (hit.filePath ? [hit.filePath] : [])))];
  if (files.length < 2) return [];
  const fileIds = files.map((file) => generateId('File', file));
  const graphParams = { fileIds, rowLimit: GRAPH_ROW_LIMIT, guess: GLOBAL_NAME_FALLBACK_REASON };
  // Require a lexical file with executable top-level calls and no importing
  // file. Look for competing roots before checking import relevance.
  // determinism: probe — a full result is discarded before testing root uniqueness.
  const roots = await executeParameterized(
    repoId,
    `
    MATCH (root:File)-[launch:CodeRelation {type: 'CALLS'}]->(entry)
    WHERE root.id IN $fileIds AND coalesce(launch.reason, '') <> $guess
      AND NOT EXISTS {
        MATCH (importer:File)-[:CodeRelation {type: 'IMPORTS'}]->(root)
        WHERE importer.id <> root.id
      }
    RETURN DISTINCT root.id AS rootId, root.filePath AS rootPath,
                    entry.id AS entryId, entry.filePath AS entryPath
    LIMIT $rowLimit
    `,
    graphParams,
  );
  if (!roots.length || roots.length >= GRAPH_ROW_LIMIT) return [];
  const { rootId, rootPath } = roots[0];
  if (roots.some((row) => row.rootId !== rootId)) return [];

  // Use resolved calls from the root or one local launch function. A direct
  // file import corroborates the call even when the source spelling is aliased.
  const callerIds = [
    rootId,
    ...roots.filter((row) => row.entryPath === rootPath).map((row) => row.entryId),
  ];
  // determinism: probe — a full result is discarded, and the remaining rows are sorted below.
  const imports = await executeParameterized(
    repoId,
    `
    MATCH (root:File)-[imp:CodeRelation {type: 'IMPORTS'}]->(target:File)
    MATCH (caller)-[call:CodeRelation {type: 'CALLS'}]->(used)
    WHERE root.id = $rootId AND target.id IN $fileIds AND root.id <> target.id
      AND coalesce(imp.reason, '') <> $documentation
      AND NOT coalesce(imp.reason, '') ENDS WITH $deferred
      AND NOT coalesce(imp.reason, '') ENDS WITH $typeOnly
      AND caller.id IN $callerIds AND used.filePath = target.filePath
      AND coalesce(call.reason, '') <> $guess
    RETURN DISTINCT used.id AS id, target.filePath AS filePath,
                    used.name AS name, used.startLine AS startLine
    LIMIT $rowLimit
    `,
    {
      ...graphParams,
      rootId,
      callerIds,
      documentation: DOCUMENTATION_LINK_REASON,
      deferred: DEFERRED_IMPORT_REASON_SUFFIX,
      typeOnly: TYPE_ONLY_IMPORT_REASON_SUFFIX,
    },
  );
  if (imports.length >= GRAPH_ROW_LIMIT) return [];

  const fileRank = new Map(files.map((file, rank) => [file, rank]));
  return imports
    .filter((row) => {
      assertQueryIdentity(row, 'id', 0, [
        ['filePath', 1],
        ['name', 2],
      ]);
      const name = `${posix.parse(row.filePath).name} ${row.name}`;
      const identifiers = words(name.replace(/([\p{Ll}\p{N}])(?=\p{Lu})/gu, '$1 '));
      return [...terms].filter((term) => identifiers.has(term)).length >= 2;
    })
    .sort(
      (a, b) => fileRank.get(a.filePath) - fileRank.get(b.filePath) || compareCodeUnits(a.id, b.id),
    )
    .map(({ filePath, name, startLine }) => ({
      filePath,
      name,
      startLine: toDisplayLine(startLine),
    }));
}

/** Rank only the CLI's compact file pointers, against its already-pinned graph. */
export async function rankCompactQueryFiles(
  repoId: string,
  query: string,
  fileLimit: number,
  directHits: CompactFilePointer[],
  lexicalHits: LexicalHit[],
): Promise<CompactFilePointer[] | undefined> {
  if (fileLimit <= DIRECT_PREFIX || !lexicalHits.length) return undefined;
  const direct = new Map<string, CompactFilePointer>();
  for (const hit of directHits) {
    if (hit.filePath && !direct.has(hit.filePath)) direct.set(hit.filePath, hit);
  }
  if (direct.size < DIRECT_PREFIX) return undefined;

  const lexical = lexicalHits.slice(0, LEXICAL_WINDOW);
  const ranked = new Map([...direct].slice(0, DIRECT_PREFIX));
  const base = await sharedBase(repoId, lexical, ranked);
  if (base) ranked.set(base.filePath, base);

  const rerankLimit = Math.min(fileLimit, RERANK_LIMIT);
  if (ranked.size < rerankLimit) {
    for (const hit of await entryImports(repoId, lexical, query)) {
      if (!ranked.has(hit.filePath)) ranked.set(hit.filePath, hit);
      if (ranked.size === rerankLimit) break;
    }
  }

  if (ranked.size === DIRECT_PREFIX) return undefined;
  for (const [filePath, hit] of direct) {
    if (!ranked.has(filePath)) ranked.set(filePath, hit);
  }
  return [...ranked.values()].slice(0, fileLimit);
}
