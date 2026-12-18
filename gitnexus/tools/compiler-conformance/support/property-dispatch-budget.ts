import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _captureLogger } from '../../../dist/core/logger.js';
import {
  afterEach,
  cleanupTempDirSync,
  expect,
  getRelationships,
  it,
  restoreEnv,
  runPipelineFromRepo,
  stubEnv,
  writeFixtureRepo,
} from './fixtures.js';

function dispatchTargets(edges: ReturnType<typeof getRelationships>, reason = 'property-dispatch') {
  return edges
    .filter((edge) => edge.rel.reason === reason)
    .map((edge) => edge.target)
    .sort((a, b) => a.localeCompare(b));
}

interface BudgetFixture {
  extension?: 'ts' | 'js';
  reverse?: boolean;
  duplicate?: boolean;
  overflow?: boolean;
  files?: Record<string, string>;
}

async function analyze(
  budget: string | undefined,
  {
    extension = 'ts',
    reverse = false,
    duplicate = false,
    overflow = false,
    files: overrides,
  }: BudgetFixture = {},
) {
  stubEnv('GITNEXUS_MAX_PROPERTY_DISPATCH_EDGES_PER_KEY', budget);
  stubEnv('GITNEXUS_MAX_PROPERTY_DISPATCH_FANOUT', '32');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-property-budget-'));
  const capture = _captureLogger();
  try {
    const files: Record<string, string> = overrides ?? {
      [`src/${reverse ? 'z' : 'a'}-registry.${extension}`]: `
export function first(callback) { callback(); }
export function second(callback) { callback(); }
export function other() {}
export const one = { run: first };
export const two = { run: second };
export const small = { go: other };
${duplicate ? 'export const alias = { run: first };' : ''}
`,
      [`src/m-calls.${extension}`]: `
export function task() {}
export function invoke(provider) {
  provider.run(task);
  provider.run(task);
  provider.run(task);
  provider.go();
}
`,
      [`src/service.${extension}`]: 'export function run() {}\n',
      [`src/plain.${extension}`]: `
import * as service from './service';
export function stable() {}
export function callPlain() { stable(); }
export function callResolved() { service.run(); }
`,
    };
    // Exceed the existing 32-target cap independently of the pair threshold.
    if (overflow)
      files['src/more.ts'] = Array.from(
        { length: 31 },
        (_, i) => `export function extra${i}() {}\nexport const table${i} = { run: extra${i} };\n`,
      ).join('');
    writeFixtureRepo(root, reverse ? Object.fromEntries(Object.entries(files).reverse()) : files);
    const result = await runPipelineFromRepo(root, () => {}, { workerPoolSize: 1 });
    return {
      calls: getRelationships(result, 'CALLS'),
      uses: getRelationships(result, 'USES'),
      records: capture.records(),
    };
  } finally {
    capture.restore();
    cleanupTempDirSync(root);
  }
}

export async function assertWholeKeyDrop(extension: 'ts' | 'js') {
  // Three member calls and two registrations produce six candidate pairs.
  const { calls, uses, records } = await analyze('5', { extension });
  expect(dispatchTargets(calls)).toEqual(['other']);
  expect(dispatchTargets(calls, 'callable-value-flow')).toEqual([]);
  expect(
    calls.filter((edge) => edge.source === 'callPlain' && edge.target === 'stable'),
  ).toHaveLength(1);
  // This call shares the dropped key but already has a precise namespace target.
  expect(calls.filter((edge) => edge.source === 'callResolved').map((edge) => edge.target)).toEqual(
    ['run'],
  );
  expect(dispatchTargets(uses, 'scope-resolution: value-ref')).toEqual([
    'first',
    'other',
    'second',
  ]);
  expect(records).toContainEqual(
    expect.objectContaining({
      skippedKeys: 1,
      skippedKeyNames: ['run'],
      skippedEdgePairs: 6,
      edgeBudget: 5,
    }),
  );
}

export function registerPropertyDispatchBudgetTests(extension: 'ts' | 'js') {
  afterEach(restoreEnv);
  it('charges a shared key only for targets on each receiver and preserves unrelated calls', async () => {
    const owned = {
      [`src/owned.${extension}`]: `
export function alpha() {}
export function beta() {}
export const one = {};
export const two = {};
one.act = alpha;
two.act = beta;
export function invoke() { one.act(); two.act(); }
export function unrelated(other) { other.act(); }
`,
    };
    const allowed = await analyze('2', { files: owned });
    expect(dispatchTargets(allowed.calls)).toEqual(['alpha', 'beta']);
    const dropped = await analyze('1', { files: owned });
    expect(dispatchTargets(dropped.calls)).toEqual([]);
    expect(dispatchTargets(dropped.uses, 'scope-resolution: value-ref')).toEqual(['alpha', 'beta']);
    expect(dropped.records).toContainEqual(
      expect.objectContaining({
        skippedKeyNames: ['act'],
        skippedEdgePairs: 2,
      }),
    );
  }, 60_000);

  it('counts a target shared by the owner and the generic key once', async () => {
    const result = await analyze('1', {
      files: {
        [`src/shared.${extension}`]: `
export function target() {}
export const table = { act: target };
export const one = {};
one.act = target;
export function invoke() { one.act(); }
`,
      },
    });
    expect(dispatchTargets(result.calls)).toEqual(['target']);
  }, 60_000);
}

export function registerDispatchBudgetCases() {
  const allTargets = ['first', 'first', 'first', 'other', 'second', 'second', 'second'];
  it('reports a registration overflow with no eligible call sites', async () => {
    const registrations = Array.from(
      { length: 33 },
      (_, i) => `export function f${i}() {}\nexport const table${i} = { unused: f${i} };\n`,
    ).join('');
    const { records } = await analyze('100', { files: { 'src/unused.ts': registrations } });
    expect(records).toContainEqual(
      expect.objectContaining({
        msg: 'property-dispatch: registrations exceeded the fan-out limit without eligible calls',
        skippedKeys: 1,
        skippedKeyNames: ['unused'],
        skippedEdgePairs: 0,
      }),
    );
  }, 60_000);

  it('allows a one-pair key at the minimum positive budget', async () => {
    const { calls, records } = await analyze('1');
    expect(dispatchTargets(calls)).toEqual(['other']);
    expect(records).toContainEqual(
      expect.objectContaining({
        skippedKeyNames: ['run'],
        skippedEdgePairs: 6,
        edgeBudget: 1,
      }),
    );
  }, 60_000);

  it.each(['6', '7'])(
    'preserves all calls at or below budget %s',
    async (budget) => {
      const { calls } = await analyze(budget);
      expect(dispatchTargets(calls)).toEqual(allTargets);
      expect(dispatchTargets(calls, 'callable-value-flow')).toEqual(['task', 'task']);
    },
    60_000,
  );

  it('counts distinct targets rather than duplicate registrations', async () => {
    const { calls, uses } = await analyze('6', { duplicate: true });
    expect(dispatchTargets(calls)).toEqual(allTargets);
    expect(dispatchTargets(uses, 'scope-resolution: value-ref')).toEqual([
      'first',
      'first',
      'other',
      'second',
    ]);
  }, 60_000);

  it('makes the same whole-key decision when registration and call file order changes', async () => {
    const { calls, records } = await analyze('5', { reverse: true });
    expect(dispatchTargets(calls)).toEqual(['other']);
    expect(records).toContainEqual(
      expect.objectContaining({
        skippedKeyNames: ['run'],
        skippedEdgePairs: 6,
      }),
    );
  }, 60_000);

  it('keeps the existing registration-fanout cap when the pair budget allows the key', async () => {
    const { calls, records } = await analyze('100', { overflow: true });
    expect(dispatchTargets(calls)).toEqual(['other']);
    expect(records).toContainEqual(
      expect.objectContaining({
        skippedKeys: 1,
        skippedKeyNames: ['run'],
        skippedEdgePairs: 99,
        fanoutCap: 32,
      }),
    );
  }, 60_000);

  it.each([undefined, '', '0', '-1', '1.5', 'NaN', 'Infinity', '9007199254740992'])(
    'preserves existing dispatch when the budget is %s',
    async (budget) => {
      const { calls } = await analyze(budget);
      expect(dispatchTargets(calls)).toEqual(allTargets);
    },
    60_000,
  );
}
