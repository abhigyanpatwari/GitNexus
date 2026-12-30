import assert from 'node:assert/strict';
import { test } from 'node:test';
import { afterAll, beforeAll, describe, expect, formatTitle, it } from './fixtures.js';

test('integer offsets consume their own argument in parameterized case names', () => {
  assert.equal(
    formatTitle('%s +%i calls %s.m at %i:%i', ['conditionalExit', 2, 'A', 13, 14], 0),
    'conditionalExit +2 calls A.m at 13:14',
  );
});

test('membership checks sets and arrays by identity and strings by substring', () => {
  const value = { name: 'render' };
  const entries = [value, 'helper'];
  for (const collection of [entries, new Set(entries)]) {
    expect(collection).toContain(value);
    expect(collection).toContain('helper');
    expect(collection).not.toContain({ name: 'render' });
    assert.throws(() => expect(collection).toContain('missing'), assert.AssertionError);
    assert.throws(() => expect(collection).not.toContain('helper'), assert.AssertionError);
  }
  expect(entries).toContainEqual({ name: 'render' });
  expect('render helper').toContain('helper');
});

test('nested partial matches require the expected keys, types and values', () => {
  const row = expect.objectContaining({
    caller: expect.any(String),
    target: expect.stringContaining('Save'),
    range: { lines: [1, 2] },
  });
  const valid = { caller: 'Run', target: 'User.Save', range: { lines: [1, 2], col: 3 } };
  expect([valid]).toContainEqual(row);
  for (const invalid of [
    { ...valid, caller: 0 },
    { ...valid, target: 'User.Load' },
    { ...valid, range: { lines: [2, 1] } },
    { ...valid, range: { lines: [1, 2, 3] } },
  ]) {
    assert.throws(() => expect([invalid]).toContainEqual(row), assert.AssertionError);
    expect([invalid]).not.toContainEqual(row);
  }
  assert.throws(() => expect({}).toMatchObject({ missing: undefined }), assert.AssertionError);
});

test('exact matches preserve multiplicity, key sets and array order', () => {
  expect([{ site: 'a' }]).toEqual([{ site: expect.stringMatching(/^a$/) }]);
  assert.throws(() => expect([{ site: 'b' }]).toEqual([{ site: expect.stringMatching(/^a$/) }]));
  assert.throws(() => expect({ n: 1, extra: true }).toEqual({ n: 1 }));
  assert.throws(() => expect(['a', 'a']).toEqual(['a']));
  assert.throws(() => expect(['b', 'a']).toEqual(['a', 'b']));
  assert.throws(() => expect(['a']).not.toEqual(expect.arrayContaining(['a'])));
});

describe.skipIf(false)('resolution suite registration', () => {
  const seen: string[] = [];
  beforeAll(() => {
    seen.push('setup');
  }, 5_000);
  it.each([{ name: 'first' }, { name: 'second' }])(
    'object row $name',
    ({ name }) => {
      seen.push(name);
    },
    5_000,
  );
  it.each<[string, number]>([['tuple', 3]])('%s row %d', (label, length) => {
    assert.equal(seen.length, length);
    seen.push(label);
  });
  afterAll(() => assert.deepEqual(seen, ['setup', 'first', 'second', 'tuple']));
});
