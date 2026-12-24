import { FTS_INDEXES, type FTSIndexDefinition } from './fts-schema.js';

/**
 * Prove which searchable tables are empty using one bounded presence query.
 * No metadata or cross-request cache: a formerly empty table can gain rows.
 * Unreadable, missing or malformed evidence proves nothing, so callers retain
 * their normal index build/query/verification behavior on that path.
 */
export async function readEmptyFtsTables(
  executeQuery: (cypher: string) => Promise<unknown[]>,
  indexes: readonly FTSIndexDefinition[] = FTS_INDEXES,
): Promise<Set<string>> {
  const tables = [...new Set(indexes.map((index) => index.table))];
  if (tables.length === 0 || tables.some((table) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(table))) {
    return new Set();
  }
  try {
    const rows = await executeQuery(
      tables
        .map(
          // Aggregate before projecting the table name: grouping by a literal
          // yields no row for an empty table in LadybugDB.
          (table) => {
            // determinism: probe — only presence is returned, never row identity.
            return `MATCH (n:\`${table}\`) WITH n LIMIT 1 WITH count(n) AS rowCount RETURN '${table}' AS tableName, rowCount`;
          },
        )
        .join(' UNION ALL '),
    );
    if (!Array.isArray(rows) || rows.length !== tables.length) return new Set();
    const remaining = new Set(tables);
    const empty = new Set<string>();
    for (const row of rows) {
      if (!row || typeof row !== 'object') return new Set();
      const { tableName, rowCount } = row as Record<string, unknown>;
      if (typeof tableName !== 'string' || !remaining.delete(tableName)) return new Set();
      if (
        !(typeof rowCount === 'number' && Number.isSafeInteger(rowCount) && rowCount >= 0) &&
        !(typeof rowCount === 'bigint' && rowCount >= 0n)
      )
        return new Set();
      if (rowCount === 0 || rowCount === 0n) empty.add(tableName);
    }
    return empty;
  } catch {
    return new Set();
  }
}

/**
 * Index tables that cannot bind the columns they cover, each with the binder's
 * reason. A store built before a covered column existed (`nameTerms`, #549)
 * cannot have its indexes recreated in place. Any other failure proves nothing
 * either way and is thrown, so a caller can stop before it drops an index.
 */
export async function findMissingFtsColumns(
  executeQuery: (cypher: string) => Promise<unknown[]>,
  indexes: readonly FTSIndexDefinition[] = FTS_INDEXES,
): Promise<string[]> {
  const missing: string[] = [];
  for (const { table, properties } of indexes) {
    const columns = properties.map((property) => `n.\`${property}\``).join(', ');
    try {
      await executeQuery(`MATCH (n:\`${table}\`) RETURN ${columns} LIMIT 0`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reason =
        /Binder exception: ((?:Cannot find property|Table \S+ does not exist)[^\n]*)/.exec(message);
      if (!reason) throw error;
      missing.push(`${table} (${reason[1]})`);
    }
  }
  return missing;
}
