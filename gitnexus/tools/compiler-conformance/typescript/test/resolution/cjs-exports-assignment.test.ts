import { labelsFor } from '../../../support/worker.js';
import { describe, expect, it } from '../../../support/fixtures.js';
describe('#2723 CommonJS export assignment emits a Function node', () => {
  it('TS parity: exports.foo = function () {}', async () => {
    expect(
      await labelsFor(
        'src/f.ts',
        'exports.tsExport = function (x: number) { return x; };\n',
        'tsExport',
      ),
    ).toEqual(['Function']);
  });
});
