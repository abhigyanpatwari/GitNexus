import { labelsFor, callTargetsFor } from '../../../support/worker.js';
import { describe, expect, it } from '../../../support/fixtures.js';
describe('closure bindings emit a single Function node in every language', () => {
  it('Swift: let f = { ... }', async () => {
    expect(
      await labelsFor(
        'src/Handler.swift',
        'let handler = { (x: Int) -> Int in return x }\n',
        'handler',
      ),
    ).toEqual(['Function']);
  });
});
describe('calls to a closure binding resolve to its Function node', () => {
  it('Swift: handler(1) resolves', async () => {
    const targets = await callTargetsFor(
      'App.swift',
      'let handler = { (x: Int) -> Int in return x }\n\nfunc caller() -> Int {\n    return handler(1)\n}\n',
    );

    expect(targets).toEqual(['Function:App.swift:handler']);
  });
});
