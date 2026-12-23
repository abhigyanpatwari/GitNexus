/**
 * Per-file digests of the graph rows an incremental write owns.
 *
 * A resolution group says "any member's edges may change when one member
 * changes". Rewriting every member is always correct and, for a group as wide
 * as a whole language, always a full database write. The pipeline has already
 * built the complete new graph, so the question "did this unchanged file's rows
 * change?" has an exact answer: compare a digest of its new rows with the
 * digest recorded when its rows were last written.
 *
 * A file's rows are its nodes plus the file-to-file relationships that leave
 * them. Graph-wide nodes and relationships are excluded: their owning phases
 * delete and re-extract them on every run, whatever the write set is.
 */

import { hash as hashRow } from 'node:crypto';
import type { GraphNode, GraphRelationship } from 'gitnexus-shared';
import type { KnowledgeGraph } from '../graph/types.js';
import { isGraphWideNode, isGraphWideRelationship } from './subgraph-extract.js';

const WORDS = 4;

/** Every file with rows, in graph order. A file that was not asked for has no digest. */
export type FileRowDigests = ReadonlyMap<string, string | undefined>;

/**
 * Order-independent: rows are hashed one by one and summed, so emission order
 * and graph storage layout cannot change a digest. The row count is part of it.
 *
 * Hashing dominates the cost, and a surgical write needs digests only for the
 * files it compares or writes. `files` selects them; `known` keeps the digests
 * an earlier call on the same graph already produced.
 */
export function computeFileRowDigests(
  graph: KnowledgeGraph,
  files: ReadonlySet<string> | 'all' = 'all',
  known?: FileRowDigests,
): FileRowDigests {
  const digests = new Map<string, string | undefined>(known);
  const sums = new Map<string, Uint32Array>();
  const fileOf = new Map<string, string>();
  const add = (sum: Uint32Array, row: string): void => {
    const hash = hashRow('sha1', row, 'buffer');
    for (let word = 0; word < WORDS; word++) sum[word] += hash.readUInt32LE(word * 4);
    sum[WORDS]++;
  };
  graph.forEachNode((node: GraphNode) => {
    const file = node.properties?.filePath as string | undefined;
    if (!file || isGraphWideNode(node)) return;
    fileOf.set(node.id, file);
    let sum = sums.get(file);
    if (sum === undefined) {
      if (!digests.has(file)) digests.set(file, undefined);
      if (known?.get(file) !== undefined || (files !== 'all' && !files.has(file))) return;
      sum = new Uint32Array(WORDS + 1);
      sums.set(file, sum);
    }
    add(sum, `${node.label}\n${node.id}\n${JSON.stringify(node.properties)}`);
  });
  graph.forEachRelationship((relationship: GraphRelationship) => {
    if (isGraphWideRelationship(relationship)) return;
    const sum = sums.get(fileOf.get(relationship.sourceId) ?? '');
    if (sum === undefined || !fileOf.has(relationship.targetId)) return;
    add(
      sum,
      `${relationship.type}\n${relationship.sourceId}\n${relationship.targetId}\n` +
        `${relationship.confidence}\n${relationship.reason}`,
    );
  });
  for (const [file, sum] of sums) {
    digests.set(
      file,
      Buffer.from(sum.buffer, sum.byteOffset, sum.byteLength).toString('base64url'),
    );
  }
  return digests;
}

/**
 * The digests to record after a run. A recorded digest must describe the rows
 * the database holds for that file, so a file takes its new digest only when
 * this run wrote its rows. A file that was not written keeps the digest it had;
 * a file with no trustworthy record gets none, and the next comparison treats
 * it as changed.
 */
export function nextFileRowDigests(
  previous: Readonly<Record<string, string>> | undefined,
  current: FileRowDigests,
  written: ReadonlySet<string> | 'all',
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [file, digest] of current) {
    const recorded = written === 'all' || written.has(file) ? digest : previous?.[file];
    if (recorded !== undefined) next[file] = recorded;
  }
  return next;
}
