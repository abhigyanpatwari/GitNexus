import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  after as nodeAfter,
  before as nodeBefore,
  describe as nodeDescribe,
  it as nodeIt,
} from 'node:test';
import { format, isDeepStrictEqual } from 'node:util';
import type { PipelineOptions } from '../../../dist/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../../dist/types/pipeline.js';
import { writeFixtureRepo } from '../../../test/helpers/resolution-graph.js';
import { cleanupTempDirSync } from '../../../test/helpers/test-db.js';

export { mock, beforeEach, afterEach } from 'node:test';
export {
  edgeSet,
  findDanglingEdges,
  getNodesByLabel,
  getNodesByLabelFull,
  getNodesForFile,
  getRelationships,
  getResolutionOutcomes,
  hasAccessesAtSite,
  suppressionReasonsAt,
  type OutcomeSite,
  type RelEdge,
} from '../../../test/helpers/resolution-graph.js';
export { cleanupTempDirSync, writeFixtureRepo, type PipelineOptions, type PipelineResult };

// Load the pipeline after a suite has registered any module mocks.
export const runPipelineFromRepo: typeof import('../../../dist/core/ingestion/pipeline.js').runPipelineFromRepo =
  async (...args) => {
    const pipeline = await import('../../../dist/core/ingestion/pipeline.js');
    return pipeline.runPipelineFromRepo(...args);
  };

const fixturesRoot = path.resolve(import.meta.dirname, '../../../test/fixtures');
export const FIXTURES = path.join(fixturesRoot, 'lang-resolution');
export const CROSS_FILE_FIXTURES = path.join(fixturesRoot, 'cross-file-binding');

const softErrorsStorage = new AsyncLocalStorage<unknown[]>();

async function runWithSoftAssertions(handler: () => unknown): Promise<void> {
  const errors: unknown[] = [];
  await softErrorsStorage.run(errors, async () => {
    await handler();
  });
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, `${errors.length} soft assertion(s) failed`);
  }
}

type SuiteTimeout = number | { timeout?: number };
type CaseBody = () => void | Promise<void>;
type RowArgs<R> = R extends readonly unknown[] ? [...R] : [R];

interface SuiteRunner {
  (name: string, body: CaseBody, timeout?: SuiteTimeout): void;
  (name: string, options: SuiteTimeout, body: CaseBody): void;
  each<const R>(
    rows: readonly R[],
  ): (
    title: string,
    body: (...args: RowArgs<R>) => void | Promise<void>,
    timeout?: SuiteTimeout,
  ) => void;
  skipIf(condition: boolean): SuiteRunner;
}

function toTestOptions(timeout?: SuiteTimeout) {
  return typeof timeout === 'number' ? { timeout } : (timeout ?? {});
}

export function before(fn: Parameters<typeof nodeBefore>[0], options?: SuiteTimeout) {
  nodeBefore(fn, toTestOptions(options));
}

export function after(fn: Parameters<typeof nodeAfter>[0], options?: SuiteTimeout) {
  nodeAfter(fn, toTestOptions(options));
}

export { before as beforeAll, after as afterAll };

export function formatTitle(template: string, args: readonly unknown[], index: number): string {
  let idx = 0;
  return template.replace(/%[sdijfo%#]|\$(\w+)/g, (spec, key) => {
    if (spec === '%%') return '%';
    if (spec === '%#') return String(index);
    if (key !== undefined) {
      const row = args[0];
      if (row && typeof row === 'object' && Object.hasOwn(row, key)) {
        const value = Reflect.get(row, key);
        return typeof value === 'string' ? value : JSON.stringify(value);
      }
      return spec;
    }
    const val = args[idx++];
    if (spec === '%s') return String(val);
    if (spec === '%i') return format('%i', val);
    if (spec === '%d' || spec === '%f') return String(Number(val));
    return JSON.stringify(val);
  });
}

function makeSuiteRunner(base: typeof nodeIt | typeof nodeDescribe, skip = false): SuiteRunner {
  function register(name: string, arg: CaseBody | SuiteTimeout, last?: CaseBody | SuiteTimeout) {
    const body = typeof arg === 'function' ? arg : last;
    const timeout = typeof arg === 'function' ? last : arg;
    if (typeof body !== 'function' || typeof timeout === 'function')
      throw new TypeError('Invalid test registration for ' + name);
    const options = { ...toTestOptions(timeout), skip };
    if (base === nodeIt)
      nodeIt(name, { timeout: 120_000, ...options }, () => runWithSoftAssertions(body));
    else nodeDescribe(name, options, body);
  }
  function each<const R>(rows: readonly R[]) {
    return (
      title: string,
      body: (...args: RowArgs<R>) => void | Promise<void>,
      timeout?: SuiteTimeout,
    ) => {
      for (const [index, row] of rows.entries()) {
        const args = (Array.isArray(row) ? row : [row]) as RowArgs<R>;
        register(formatTitle(title, args, index), () => body(...args), timeout);
      }
    };
  }
  return Object.assign(register, {
    each,
    skipIf: (condition: boolean) => makeSuiteRunner(base, skip || condition),
  });
}

export const it = makeSuiteRunner(nodeIt);
export const describe = makeSuiteRunner(nodeDescribe);

/** Run one pipeline per suite, including for projects stored on disk. */
export function useProject(
  directory: string | (() => string),
  options?: PipelineOptions,
  timeoutMs = 60_000,
): () => PipelineResult {
  let result: PipelineResult | undefined;
  before(
    async () => {
      const root = typeof directory === 'string' ? directory : directory();
      result = await runPipelineFromRepo(root, () => {}, options);
    },
    { timeout: timeoutMs },
  );
  return () => {
    if (result === undefined) throw new Error('pipeline did not run');
    return result;
  };
}

export function useFixture(
  prefix: string,
  files: Record<string, string>,
  options?: PipelineOptions,
  timeoutMs = 60_000,
): () => PipelineResult {
  let root = '';
  const result = useProject(
    () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), `gitnexus-${prefix}-`));
      writeFixtureRepo(root, files);
      return root;
    },
    options,
    timeoutMs,
  );
  after(() => {
    if (root !== '') cleanupTempDirSync(root);
  });
  return result;
}

const ASYMMETRIC = Symbol('asymmetricMatch');
type Match = { [ASYMMETRIC](value: unknown): boolean };

function isMatcher(expected: unknown): expected is Match {
  return !!expected && typeof expected === 'object' && ASYMMETRIC in expected;
}

function deepMatches(actual: unknown, expected: unknown): boolean {
  if (isMatcher(expected)) return expected[ASYMMETRIC](actual);
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => deepMatches(actual[index], item))
    );
  }
  if (
    expected &&
    typeof expected === 'object' &&
    Object.getPrototypeOf(expected) === Object.prototype
  ) {
    return (
      !!actual &&
      typeof actual === 'object' &&
      Object.getPrototypeOf(actual) === Object.prototype &&
      Reflect.ownKeys(actual).length === Reflect.ownKeys(expected).length &&
      Reflect.ownKeys(expected).every(
        (key) =>
          Object.hasOwn(actual, key) &&
          deepMatches(Reflect.get(actual, key), Reflect.get(expected, key)),
      )
    );
  }
  return isDeepStrictEqual(actual, expected);
}

function matchesPartial(actual: unknown, expected: unknown): boolean {
  if (isMatcher(expected)) return expected[ASYMMETRIC](actual);
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => matchesPartial(actual[index], item))
    );
  }
  if (expected && typeof expected === 'object' && !(expected instanceof RegExp)) {
    if (!actual || typeof actual !== 'object') return false;
    const record = actual as Record<string, unknown>;
    for (const [key, val] of Object.entries(expected)) {
      if (!(key in record) || !matchesPartial(record[key], val)) return false;
    }
    return true;
  }
  return deepMatches(actual, expected);
}

function matchesObject(actual: unknown, expected: unknown): boolean {
  return matchesPartial(actual, expected);
}

function containsValue(actual: unknown, item: unknown): boolean {
  if (typeof actual === 'string' && typeof item === 'string') return actual.includes(item);
  if (actual instanceof Set) return actual.has(item);
  if (Array.isArray(actual)) return actual.includes(item);
  return false;
}

function createMatchers(actual: unknown, negated: boolean, label?: string, soft = false) {
  const prefix = label ? `${label}: ` : '';
  const runAssertion = (fn: () => void) => {
    try {
      fn();
    } catch (err) {
      const store = soft ? softErrorsStorage.getStore() : undefined;
      if (store) {
        store.push(err);
        return;
      }
      throw err;
    }
  };
  const check = (cond: boolean, message: string) => {
    runAssertion(() => {
      assert.ok(negated ? !cond : cond, prefix + message);
    });
  };
  return {
    toBe(expected: unknown) {
      runAssertion(() => {
        if (negated) assert.notStrictEqual(actual, expected, label);
        else assert.strictEqual(actual, expected, label);
      });
    },
    toEqual(expected: unknown) {
      runAssertion(() => {
        if (negated) {
          assert.ok(!deepMatches(actual, expected), label ?? `Expected values not to be equal`);
        } else if (!deepMatches(actual, expected)) {
          assert.deepStrictEqual(actual, expected, label);
        }
      });
    },
    toBeDefined() {
      check(
        actual !== undefined,
        `Expected value ${negated ? 'to be undefined' : 'to be defined'}`,
      );
    },
    toBeUndefined() {
      check(
        actual === undefined,
        `Expected value ${negated ? 'not to be undefined' : 'to be undefined'}`,
      );
    },
    toBeGreaterThan(n: number) {
      check(typeof actual === 'number' && actual > n, `Expected ${actual} > ${n}`);
    },
    toBeGreaterThanOrEqual(n: number) {
      check(typeof actual === 'number' && actual >= n, `Expected ${actual} >= ${n}`);
    },
    toBeLessThan(n: number) {
      check(typeof actual === 'number' && actual < n, 'Expected ' + actual + ' < ' + n);
    },
    toBeLessThanOrEqual(n: number) {
      check(typeof actual === 'number' && actual <= n, 'Expected ' + actual + ' <= ' + n);
    },
    toBeNull() {
      check(actual === null, 'Unexpected null comparison');
    },
    toBeFalsy() {
      check(!actual, 'Expected a falsy value');
    },
    toContainEqual(item: unknown) {
      check(
        Array.isArray(actual) && actual.some((entry) => deepMatches(entry, item)),
        'No matching element in ' + JSON.stringify(actual) + ' for ' + JSON.stringify(item),
      );
    },

    toHaveLength(len: number) {
      const actualLen = (actual as { length?: number })?.length;
      check(actualLen === len, `Expected length ${actualLen} === ${len}`);
    },
    toContain(item: unknown) {
      check(
        containsValue(actual, item),
        `Expected ${JSON.stringify(actual instanceof Set ? [...actual] : actual)} to contain ${JSON.stringify(item)}`,
      );
    },
    toMatch(pattern: RegExp | string) {
      const re = pattern;
      check(
        typeof actual === 'string' &&
          (typeof re === 'string' ? actual.includes(re) : re.test(actual)),
        `Expected ${String(actual)} to match ${re}`,
      );
    },
    toMatchObject(expected: Record<string, unknown> | readonly unknown[]) {
      check(
        matchesObject(actual, expected),
        `Expected ${JSON.stringify(actual)} to match ${JSON.stringify(expected)}`,
      );
    },
  };
}

export const expect = Object.assign(
  (actual: unknown, label?: string) => ({
    ...createMatchers(actual, false, label),
    not: createMatchers(actual, true, label),
  }),
  {
    soft(actual: unknown, label?: string) {
      return {
        ...createMatchers(actual, false, label, true),
        not: createMatchers(actual, true, label, true),
      };
    },
    arrayContaining(items: readonly unknown[]): Match {
      return {
        [ASYMMETRIC]: (value) =>
          Array.isArray(value) &&
          items.every((item) => value.some((entry) => deepMatches(entry, item))),
      };
    },
    objectContaining(partial: Record<string, unknown>): Match {
      return { [ASYMMETRIC]: (value) => matchesObject(value, partial) };
    },
    stringMatching(pattern: RegExp): Match {
      return { [ASYMMETRIC]: (value) => typeof value === 'string' && pattern.test(value) };
    },
    stringContaining(needle: string): Match {
      return { [ASYMMETRIC]: (value) => typeof value === 'string' && value.includes(needle) };
    },
    any(type: StringConstructor | ObjectConstructor | ArrayConstructor): Match {
      return {
        [ASYMMETRIC]: (value) => {
          if (type === String) return typeof value === 'string';
          if (type === Array) return Array.isArray(value);
          return value !== null && typeof value === 'object';
        },
      };
    },
  },
);

const originalEnv = new Map<string, string | undefined>();

export function stubEnv(name: string, value: string | undefined) {
  if (!originalEnv.has(name)) originalEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

export function restoreEnv() {
  for (const [name, previous] of originalEnv) {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
  originalEnv.clear();
}
