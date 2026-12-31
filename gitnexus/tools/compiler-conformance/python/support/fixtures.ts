import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  runPipelineFromRepo,
  type PipelineOptions,
} from '../../../../dist/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../../../dist/types/pipeline.js';
import { writeFixtureRepo } from '../../../../test/helpers/resolution-graph.js';
import { cleanupTempDirSync } from '../../../../test/helpers/test-db.js';
import { ordered } from './ordered.mjs';
import { checkInlinePythonProject } from '../check.mjs';
import { runPythonPipeline } from '../free-call-bindings.mjs';
import { assertStaticPublications } from './static-publications.js';

export { runPipelineFromRepo, writeFixtureRepo, type PipelineResult };
export {
  getRelationships,
  getNodesByLabel,
  getNodesByLabelFull,
} from '../../../../test/helpers/resolution-graph.js';

const fixturesRoot = path.resolve(import.meta.dirname, '../../../../test/fixtures');
export const FIXTURES = path.join(fixturesRoot, 'lang-resolution');
export const CROSS_FILE_FIXTURES = path.join(fixturesRoot, 'cross-file-binding');

export async function runInlineProject(
  id: string,
  ...args: Parameters<typeof runPipelineFromRepo>
): Promise<PipelineResult> {
  const pipeline = await runPythonPipeline(...args);
  assertStaticPublications(id, pipeline);
  if (process.env.GITNEXUS_PYTHON_PLATFORM_CHECK !== '1') {
    checkInlinePythonProject(id, args[0], pipeline);
  }
  return pipeline;
}

function createInlineFixtureDir(id: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gitnexus-python-${path.basename(id)}-`));
  try {
    writeFixtureRepo(dir, files);
    return dir;
  } catch (error) {
    cleanupTempDirSync(dir);
    throw error;
  }
}

interface InlineFixtureCase {
  name: string;
  id: string;
  files: Record<string, string>;
  verify?: (result: PipelineResult) => void;
}

/** Give each inline case its own temporary project and its own reported assertion. */
export function describeInlineProjects(suite: string, cases: readonly InlineFixtureCase[]): void {
  describe(suite, () => {
    for (const { name, id, files, verify } of cases) {
      it(name, { timeout: 60_000 }, async (t) => {
        const dir = createInlineFixtureDir(id, files);
        t.after(() => cleanupTempDirSync(dir));
        const result = await runInlineProject(id, dir, () => {});
        verify?.(result);
      });
    }
  });
}

/** Run the built pipeline once for the graph assertions in this suite. */
export function useDirectoryFixture(fixture: string): () => PipelineResult {
  let result: PipelineResult;
  before(
    async () => {
      result = await runPythonPipeline(path.join(fixturesRoot, fixture), () => {});
      assertStaticPublications(fixture, result);
    },
    { timeout: 60_000 },
  );
  return () => {
    assert.ok(result, `Missing pipeline result for ${fixture}`);
    return result;
  };
}

export function useFixture(
  id: string,
  files: Record<string, string>,
  options?: PipelineOptions,
  timeout = 60_000,
): () => PipelineResult {
  let dir: string;
  let result: PipelineResult;
  before(
    async () => {
      dir = createInlineFixtureDir(id, files);
      result = await runInlineProject(id, dir, () => {}, options);
    },
    { timeout },
  );
  after(() => {
    if (dir) cleanupTempDirSync(dir);
  });
  return () => {
    assert.ok(result, `Missing pipeline result for ${id}`);
    return result;
  };
}

export function edgeSet(edges: Array<{ source: string; target: string }>): string[] {
  return ordered(edges.map(({ source, target }) => `${source} → ${target}`));
}

export function getResolutionOutcomes(result: PipelineResult) {
  return result.resolutionOutcomes ?? [];
}

/** Each expectation can select a subset of a relationship's properties. Its position is immaterial. */
export function assertIncludes(
  actual: readonly unknown[],
  expected: readonly unknown[],
  message?: string,
) {
  for (const item of expected) assert.partialDeepStrictEqual(actual, [item], message);
}

export function assertOneObject(actual: readonly unknown[], expected: object, message?: string) {
  assert.equal(actual.length, 1, message);
  assert.partialDeepStrictEqual(actual[0], expected, message);
}

export function assertOneString(
  actual: readonly string[],
  expected: string | RegExp,
  message?: string,
) {
  assert.equal(actual.length, 1, message);
  if (typeof expected === 'string') assert.ok(actual[0].includes(expected), message);
  else assert.match(actual[0], expected, message);
}
