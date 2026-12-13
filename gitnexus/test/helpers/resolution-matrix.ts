import type { PipelineOptions } from '../../src/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../src/types/pipeline.js';

type SuiteRunner = (title: string, body: () => void | Promise<void>) => unknown;

/** Test registration and fixture lifecycle shared by Vitest and native conformance. */
export interface ResolutionTests {
  describe: SuiteRunner & { skipIf(condition: boolean): SuiteRunner };
  it: SuiteRunner & { skipIf(condition: boolean): SuiteRunner };
  beforeAll(body: () => Promise<void>, timeout: number): unknown;
  expect(
    value: unknown,
    message?: string,
  ): {
    toEqual(expected: unknown): void;
    toBeDefined(): void;
    toMatchObject(expected: Record<string, unknown> | readonly unknown[]): void;
    toHaveLength(length: number): void;
  };
  runPipelineFromRepo: typeof import('../../src/core/ingestion/pipeline.js').runPipelineFromRepo;
  useFixture(
    prefix: string,
    files: Record<string, string>,
    options?: PipelineOptions,
    timeoutMs?: number,
  ): () => PipelineResult;
}
