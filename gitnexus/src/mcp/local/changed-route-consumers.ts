import { GLOBAL_NAME_FALLBACK_REASON } from 'gitnexus-shared';
import { executeParameterized } from '../../core/lbug/pool-adapter.js';
import { LBUG_ID_PROBE_BATCH_SIZE } from '../../core/lbug/query-batch.js';
import { chunk } from '../../lib/utils.js';

export interface ChangedRouteConsumer {
  route: string;
  method: string | null;
  handler: string;
  changedSymbol: string;
  file: string;
  callers: string[];
}

/** Direct handler edits and edits in a callable reached by the registered handler. */
export async function changedRouteConsumers(
  repoId: string,
  changedIds: string[],
  lookupCallers: (
    ids: string[],
  ) => Promise<ReadonlyMap<string, { filePath: string }[]> | undefined>,
  limit: number,
): Promise<{ consumers: ChangedRouteConsumer[]; truncated: boolean }> {
  const rows: Array<Omit<ChangedRouteConsumer, 'callers'> & { reason: string }> = [];
  let truncated = false;
  batches: for (const ids of chunk(changedIds, LBUG_ID_PROBE_BATCH_SIZE)) {
    for (const direct of [true, false]) {
      const changed = direct ? 'h' : 's';
      const path = direct ? '' : "MATCH (h)-[c:CodeRelation {type:'CALLS'}]->(s)";
      const relevant = direct ? '' : ' AND (c.reason IS NULL OR c.reason <> $fallback)';
      const found = await executeParameterized(
        repoId,
        `
        MATCH (f:File)-[e:CodeRelation {type:'FETCHES'}]->(r:Route)
          <-[:CodeRelation {type:'HANDLES_ROUTE'}]-(h)
        ${path}
        WHERE ${changed}.id IN $ids AND h.id = r.handlerSymbolId${relevant}
        RETURN DISTINCT r.name AS route, r.method AS method, h.id AS handler,
          ${changed}.id AS changedSymbol, f.filePath AS file, e.reason AS reason
        ORDER BY route, method, handler, changedSymbol, file
        LIMIT ${limit + 1 - rows.length}`,
        direct ? { ids } : { ids, fallback: GLOBAL_NAME_FALLBACK_REASON },
      );
      for (const row of found) {
        if (rows.length === limit) {
          truncated = true;
          break batches;
        }
        if (row.route && row.handler && row.file)
          rows.push({
            route: row.route,
            method: row.method,
            handler: row.handler,
            changedSymbol: row.changedSymbol,
            file: row.file,
            reason: row.reason,
          });
      }
    }
  }
  const via = (reason: string) =>
    (reason ?? '')
      .split('|')
      .filter((s) => s.startsWith('via:'))
      .map((s) => s.slice(4));
  const viaIds = new Set(rows.flatMap((r) => via(r.reason)));
  const callers = new Map<string, { filePath: string }[]>();
  for (const batch of chunk([...viaIds], LBUG_ID_PROBE_BATCH_SIZE)) {
    const found = await lookupCallers(batch);
    if (!found) throw new Error('Could not resolve HTTP request callers');
    for (const [id, list] of found) callers.set(id, list);
  }
  let remaining = limit;
  const consumers = rows.map(({ reason, ...row }) => {
    const files = [
      ...new Set(
        via(reason)
          .flatMap((id) => callers.get(id) ?? [])
          .map((c) => c.filePath)
          .filter((file) => file !== row.file),
      ),
    ].sort();
    const listed = files.slice(0, remaining);
    if (listed.length < files.length) truncated = true;
    remaining -= listed.length;
    return { ...row, callers: listed };
  });
  return { consumers, truncated };
}
