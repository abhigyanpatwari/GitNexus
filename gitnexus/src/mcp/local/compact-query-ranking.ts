import { posix } from 'node:path';
import {
  DEFERRED_IMPORT_REASON_SUFFIX,
  DOCUMENTATION_LINK_REASON,
  GLOBAL_NAME_FALLBACK_REASON,
  TYPE_ONLY_IMPORT_REASON_SUFFIX,
} from '../../core/graph/edge-reasons.js';
import { executeParameterized } from '../../core/lbug/pool-adapter.js';
import {
  assertQueryIdentity,
  assertSymbolFilePath,
  assertSymbolIdentity,
} from '../../core/lbug/query-result-integrity.js';
import { compareCodeUnits, generateId } from '../../lib/utils.js';
import type { CompactPromotions } from '../../core/search/compact-query.js';

interface LexicalHit {
  nodeId?: string;
  type?: string;
  filePath?: string;
}

const LEXICAL_WINDOW = 60;
const GRAPH_ROW_LIMIT = 65; // The final row signals overflow and invalidates the evidence.

async function sharedBase(repoId: string, lexical: LexicalHit[]): Promise<string | undefined> {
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
    assertSymbolIdentity(baseId);
    assertSymbolIdentity(derivedPath);
    let files = derivedFiles.get(baseId);
    if (!files) derivedFiles.set(baseId, (files = new Set()));
    files.add(derivedPath);
  }

  let candidate: LexicalHit | undefined;
  let mostSupport = 1;
  for (const hit of classes) {
    const support = derivedFiles.get(hit.nodeId)?.size ?? 0;
    if (support > mostSupport) {
      candidate = hit;
      mostSupport = support;
    }
  }
  return candidate?.filePath;
}

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu));
}

async function entryImports(
  repoId: string,
  lexical: LexicalHit[],
  query: string,
): Promise<string[]> {
  const terms = words(query);
  if (terms.size < 3 || query.split(/\s+/, 3).length < 3) return [];

  const files = [...new Set(lexical.flatMap((hit) => (hit.filePath ? [hit.filePath] : [])))];
  if (files.length < 2) return [];
  const fileIds = files.map((file) => generateId('File', file));
  const graphParams = {
    fileIds,
    rowLimit: GRAPH_ROW_LIMIT,
    guess: GLOBAL_NAME_FALLBACK_REASON,
    documentation: DOCUMENTATION_LINK_REASON,
    deferred: DEFERRED_IMPORT_REASON_SUFFIX,
    typeOnly: TYPE_ONLY_IMPORT_REASON_SUFFIX,
  };
  // Require a lexical file with executable top-level calls and no importing
  // file. Look for competing roots before checking import relevance.
  // determinism: probe — a full result is discarded before testing root uniqueness.
  const roots = await executeParameterized(
    repoId,
    `
    MATCH (root:File)-[launch:CodeRelation {type: 'CALLS'}]->(entry)
    WHERE root.id IN $fileIds AND coalesce(launch.reason, '') <> $guess
      AND NOT EXISTS {
        MATCH (importer:File)-[incoming:CodeRelation {type: 'IMPORTS'}]->(root)
        WHERE importer.id <> root.id
          AND coalesce(incoming.reason, '') <> $documentation
          AND NOT coalesce(incoming.reason, '') ENDS WITH $deferred
          AND NOT coalesce(incoming.reason, '') ENDS WITH $typeOnly
      }
    RETURN DISTINCT root.id AS rootId, root.filePath AS rootPath,
                    entry.id AS entryId, entry.filePath AS entryPath
    LIMIT $rowLimit
    `,
    graphParams,
  );
  if (!roots.length || roots.length >= GRAPH_ROW_LIMIT) return [];
  for (const row of roots) {
    assertQueryIdentity(row, 'rootId', 0, [['rootPath', 1]]);
    assertQueryIdentity(row, 'entryId', 2, [['entryPath', 3]]);
    assertSymbolFilePath(row.rootId, row.rootPath);
    assertSymbolFilePath(row.entryId, row.entryPath);
  }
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
                    used.name AS name
    LIMIT $rowLimit
    `,
    {
      ...graphParams,
      rootId,
      callerIds,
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
      assertSymbolFilePath(row.id, row.filePath);
      const name = `${posix.parse(row.filePath).name} ${row.name}`;
      const identifiers = words(name.replace(/([\p{Ll}\p{N}])(?=\p{Lu})/gu, '$1 '));
      return [...terms].filter((term) => identifiers.has(term)).length >= 2;
    })
    .sort(
      (a, b) => fileRank.get(a.filePath) - fileRank.get(b.filePath) || compareCodeUnits(a.id, b.id),
    )
    .map(({ filePath }) => filePath);
}

/** Use the same lexical window and database handle as the compact query. */
export async function collectCompactPromotions(
  repoId: string,
  query: string,
  lexicalHits: LexicalHit[],
): Promise<CompactPromotions | undefined> {
  const lexical = lexicalHits.slice(0, LEXICAL_WINDOW);
  const base = await sharedBase(repoId, lexical);
  const imports = await entryImports(repoId, lexical, query);
  return base || imports.length ? { base, imports } : undefined;
}
