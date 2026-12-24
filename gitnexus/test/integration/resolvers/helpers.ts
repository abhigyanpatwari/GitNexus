/**
 * Shared test helpers for language resolution integration tests.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runPipelineFromRepo } from '../../../src/core/ingestion/pipeline.js';
import type { PipelineOptions } from '../../../src/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../../src/types/pipeline.js';
import { writeFixtureRepo } from '../../helpers/resolution-graph.js';

export const FIXTURES = path.resolve(__dirname, '..', '..', 'fixtures', 'lang-resolution');
export const CROSS_FILE_FIXTURES = path.resolve(
  __dirname,
  '..',
  '..',
  'fixtures',
  'cross-file-binding',
);

export {
  edgeSet,
  findDanglingEdges,
  getNodesForFile,
  getResolutionOutcomes,
  hasAccessesAtSite,
  suppressionReasonsAt,
  type OutcomeSite,
  getNodesByLabel,
  getNodesByLabelFull,
  writeFixtureRepo,
  getRelationships,
  type RelEdge,
} from '../../helpers/resolution-graph.js';

/**
 * Materialize `files` in a temp repo, run the pipeline once for the enclosing
 * `describe`, and remove the repo after it. Returns the accessor for the result.
 */
export function useFixture(
  prefix: string,
  files: Record<string, string>,
  options?: PipelineOptions,
  timeoutMs = 60_000,
): () => PipelineResult {
  let root = '';
  let result: PipelineResult | undefined;
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), `gitnexus-${prefix}-`));
    writeFixtureRepo(root, files);
    result = await runPipelineFromRepo(root, () => {}, options);
  }, timeoutMs);
  afterAll(() => {
    if (root !== '') fs.rmSync(root, { recursive: true, force: true });
  });
  return () => {
    if (result === undefined) throw new Error('pipeline did not run');
    return result;
  };
}

// Tests can pass { skipGraphPhases: true } as third arg for faster runs
// (skips MRO, community detection, and process extraction).
export { runPipelineFromRepo };
export type { PipelineOptions, PipelineResult };

/** Shared registration for matrix rows that still belong to integration tests. */
export const matrixApi = { describe, expect, it, beforeAll, runPipelineFromRepo, useFixture };
