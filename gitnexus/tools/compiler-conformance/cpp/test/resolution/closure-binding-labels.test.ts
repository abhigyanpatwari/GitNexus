import { labelsFor, callTargetsFor, callEdgeIdsFor } from '../../../support/worker.js';
import { describe, expect, it } from '../../../support/fixtures.js';
describe('closure bindings emit a single Function node in every language', () => {
  it('C++: auto f = [](int x){ ... }', async () => {
    expect(
      await labelsFor('src/handler.cpp', 'auto handler = [](int x) { return x; };\n', 'handler'),
    ).toEqual(['Function']);
  });

  // The suppression must key on an actual closure value, never on the
  // declaration keyword — otherwise ordinary constants would vanish. One `it`
  // per language: each spins its own worker pool and four in a single test
  // exceeds the default timeout.

  it('C++: leaves a genuine variable alone', async () => {
    expect(await labelsFor('src/consts.cpp', 'auto maxSize = 10;\n', 'maxSize')).toEqual([
      'Variable',
    ]);
  });
});
describe('calls to a closure binding resolve to its Function node', () => {
  it('C++: handler(1) resolves', async () => {
    const targets = await callTargetsFor(
      'main.cpp',
      'auto handler = [](int x) { return x; };\n\nint caller() { return handler(1); }\n',
    );

    expect(targets).toContain('Function:main.cpp:handler');
  });
});
describe('the declaration route does not double-emit (#2693)', () => {
  it('C++: one CALLS edge for one call site', async () => {
    expect(
      await callEdgeIdsFor(
        'main.cpp',
        'auto handler = [](int x) { return x; };\n\nint caller() { return handler(1); }\n',
      ),
    ).toHaveLength(1);
  });
});
