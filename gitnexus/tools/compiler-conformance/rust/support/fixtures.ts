import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  after,
  before as nodeBefore,
  describe as nodeDescribe,
  it as nodeIt,
  mock,
} from 'node:test';
import {
  runPipelineFromRepo,
  type PipelineOptions,
} from '../../../../src/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../../../src/types/pipeline.js';
import {
  findDanglingEdges,
  getNodesByLabel,
  getNodesByLabelFull,
  getRelationships,
  writeFixtureRepo,
  type RelEdge,
} from '../../../../test/helpers/resolution-graph.js';

export function getResolutionOutcomes(result: PipelineResult) {
  return result.resolutionOutcomes ?? [];
}

export function edgeSet(edges: Array<{ source: string; target: string }>): string[] {
  return edges.map((e) => `${e.source} → ${e.target}`).sort();
}
import { withTestLbugDB } from '../../../../test/helpers/test-indexed-db.js';
import { cleanupTempDirSync } from '../../../../test/helpers/test-db.js';

export function before(
  fn: Parameters<typeof nodeBefore>[0],
  options?: Parameters<typeof nodeBefore>[1],
): void {
  nodeBefore(fn, options);
}

export {
  after,
  cleanupTempDirSync,
  findDanglingEdges,
  getNodesByLabel,
  getNodesByLabelFull,
  getRelationships,
  mock,
  runPipelineFromRepo,
  withTestLbugDB,
  writeFixtureRepo,
  type PipelineOptions,
  type PipelineResult,
  type RelEdge,
};

const fixturesRoot = path.resolve(import.meta.dirname, '../../../../test/fixtures');
export const FIXTURES = path.join(fixturesRoot, 'lang-resolution');
export const CROSS_FILE_FIXTURES = path.join(fixturesRoot, 'cross-file-binding');

function formatTitle(template: string, args: unknown[]): string {
  let idx = 0;
  return template.replace(/%[sdjfo%]/g, (spec) => {
    if (spec === '%%') return '%';
    const val = args[idx++];
    if (spec === '%s') return String(val);
    if (spec === '%d' || spec === '%f') return String(Number(val));
    return JSON.stringify(val);
  });
}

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

function toTestOptions(timeoutOrOpts?: SuiteTimeout): { timeout: number } | undefined {
  if (typeof timeoutOrOpts === 'number') return { timeout: timeoutOrOpts };
  if (timeoutOrOpts?.timeout !== undefined) return { timeout: timeoutOrOpts.timeout };
  return undefined;
}

function makeSuiteRunner<T extends typeof nodeIt | typeof nodeDescribe>(base: T) {
  const isTestRunner = base === nodeIt;
  const wrapHandler = (handler: (...a: unknown[]) => unknown) =>
    isTestRunner ? (...args: unknown[]) => runWithSoftAssertions(() => handler(...args)) : handler;

  const fn = ((...args: unknown[]) => {
    if (isTestRunner && args.length > 0 && typeof args[args.length - 1] === 'function') {
      const handler = args[args.length - 1] as (...a: unknown[]) => unknown;
      return (base as (...a: unknown[]) => unknown)(...args.slice(0, -1), wrapHandler(handler));
    }
    return (base as (...a: unknown[]) => unknown)(...args);
  }) as T & {
    each: (
      rows: readonly unknown[],
    ) => (name: string, cb: (...args: any[]) => unknown, timeoutOrOpts?: SuiteTimeout) => void;
    skipIf: (cond: boolean) => T;
  };
  fn.each =
    (rows: readonly unknown[]) =>
    (name: string, cb: (...args: any[]) => unknown, timeoutOrOpts?: SuiteTimeout) => {
      const opts = toTestOptions(timeoutOrOpts);
      for (const row of rows) {
        const tuple = Array.isArray(row) ? row : [row];
        const title = formatTitle(name, tuple);
        const handler = wrapHandler(() => cb(...tuple));
        if (opts) {
          (base as (t: string, o: { timeout: number }, h: () => unknown) => unknown)(
            title,
            opts,
            handler,
          );
        } else {
          (base as (t: string, h: () => unknown) => unknown)(title, handler);
        }
      }
    };
  fn.skipIf = (cond: boolean) =>
    ((name: string, ...rest: unknown[]) =>
      cond
        ? (base as { skip: (n: string, ...r: unknown[]) => unknown }).skip(name, ...rest)
        : (base as (n: string, ...r: unknown[]) => unknown)(name, ...rest)) as T;
  return fn;
}

export const it = makeSuiteRunner(nodeIt);
export const describe = makeSuiteRunner(nodeDescribe);

export function useFixture(
  prefix: string,
  files: Record<string, string>,
  options?: PipelineOptions,
  timeoutMs = 60_000,
): () => PipelineResult {
  let root = '';
  let result: PipelineResult | undefined;
  before(
    async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), `gitnexus-${prefix}-`));
      writeFixtureRepo(root, files);
      result = await runPipelineFromRepo(root, () => {}, options);
    },
    { timeout: timeoutMs },
  );
  after(() => {
    if (root !== '') cleanupTempDirSync(root);
  });
  return () => {
    if (result === undefined) throw new Error('pipeline did not run');
    return result;
  };
}

const ARRAY_CONTAINING = Symbol('arrayContaining');
const OBJECT_CONTAINING = Symbol('objectContaining');

function deepMatches(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => deepMatches(actual[index], item))
    );
  }
  if (expected && typeof expected === 'object') {
    const tagged = expected as Record<symbol, unknown>;
    if (ARRAY_CONTAINING in tagged) {
      if (!Array.isArray(actual)) return false;
      const subset = tagged[ARRAY_CONTAINING] as unknown[];
      return subset.every((item) => actual.some((el) => deepMatches(el, item)));
    }
    if (OBJECT_CONTAINING in tagged) {
      return matchesObject(actual, tagged[OBJECT_CONTAINING] as Record<string, unknown>);
    }
  }
  try {
    assert.deepStrictEqual(actual, expected);
    return true;
  } catch {
    return false;
  }
}

function matchesPartial(actual: unknown, expected: unknown): boolean {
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
      if (!matchesPartial(record[key], val)) return false;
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
  if (Array.isArray(actual)) {
    return actual.some((el) => deepMatches(el, item));
  }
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
    toHaveLength(len: number) {
      const actualLen = (actual as { length?: number })?.length;
      check(actualLen === len, `Expected length ${actualLen} === ${len}`);
    },
    toContain(item: unknown) {
      check(
        containsValue(actual, item),
        `Expected ${JSON.stringify(actual)} to contain ${JSON.stringify(item)}`,
      );
    },
    toMatch(pattern: RegExp | string) {
      const re = typeof pattern === 'string' ? new RegExp(pattern) : pattern;
      check(
        typeof actual === 'string' && re.test(actual),
        `Expected ${String(actual)} to match ${re}`,
      );
    },
    toMatchObject(expected: Record<string, unknown> | readonly unknown[]) {
      check(
        matchesObject(actual, expected),
        `Expected ${JSON.stringify(actual)} to match ${JSON.stringify(expected)}`,
      );
    },
    toThrow(pattern?: RegExp | string) {
      runAssertion(() => {
        assert.ok(typeof actual === 'function', `${prefix}Expected a function for toThrow`);
        if (negated) {
          if (pattern === undefined) {
            assert.doesNotThrow(actual as () => unknown);
          } else {
            const re =
              typeof pattern === 'string'
                ? new RegExp(pattern)
                : new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
            let threw = false;
            let err: unknown;
            try {
              (actual as () => unknown)();
            } catch (caught) {
              threw = true;
              err = caught;
            }
            if (threw) {
              const msg = err instanceof Error ? err.message : String(err);
              assert.ok(!re.test(msg), `${prefix}Expected function not to throw matching ${re}`);
            }
          }
        } else if (pattern !== undefined) {
          const re =
            typeof pattern === 'string'
              ? new RegExp(pattern)
              : new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
          assert.throws(actual as () => unknown, re);
        } else {
          assert.throws(actual as () => unknown);
        }
      });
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
    arrayContaining(items: readonly unknown[]) {
      return { [ARRAY_CONTAINING]: items };
    },
    objectContaining(partial: Record<string, unknown>) {
      return { [OBJECT_CONTAINING]: partial };
    },
  },
);
