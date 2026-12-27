import path from 'node:path';
import { compilerReport } from '../../compiler-report.mjs';
import { labelsFor } from '../../../support/worker.js';
import { describe, expect, it, writeFixtureRepo } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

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

it('uses identifier values for CommonJS loaders, handle writes and forwarding', async () => {
  const source = String.raw`function standard() { const mod = require('./service.cjs'); return mod.run(); }
function escaped() { const mod = r\u0065quire('./service.cjs'); return mod.run(); }
function shadow(r\u0065quire) { const mod = require('./trap.cjs'); return mod.run(); }
function alternate(require) { const mod = r\u0065quire('./trap.cjs'); return mod.run(); }
function changed(other) { let x = require('./service.cjs'); \u0078 = other; return x.run(); }
function backwards(other) { let \u0078 = require('./service.cjs'); x = other; return \u0078.run(); }
function retained(other) { let x = require('./service.cjs'); const first = x.run(); \u0078 = other; return first; }
function nested(other) { const x = require('./service.cjs'); { let \u0078 = other; x = other; } return x.run(); }
function declared() { const \u0078 = r\u0065quire('./service.cjs'); return x.run(); }`;
  await assertCachedCalls(
    {
      'app.cjs': source,
      'app.cts': source,
      'service.cjs': `exports.run = function () { return 1; };
exports.saved = function () { return 2; };`,
      'trap.cjs': 'exports.run = function () { return 3; };',
      'rebound.cjs': String.raw`function rebound(replacement) {
  r\u0065quire = replacement;
  const mod = require('./trap.cjs');
  return mod.run();
}`,
      'forward.cjs': String.raw`const \u006cib = r\u0065quire('./service.cjs');
exports.good = lib.run;
let { saved, run } = require('./service.cjs');
\u0072un = () => -1;
exports.bad = run;
exports.kept = sav\u0065d;`,
      'consumer.cjs': `const { good, bad, kept } = require('./forward.cjs');
function original() { return good(); }
function replaced() { return bad(); }
function sibling() { return kept(); }`,
    },
    [
      ...['cjs', 'cts'].flatMap((ext) =>
        ['standard', 'escaped', 'retained', 'nested', 'declared'].map(
          (name) => `Function:app.${ext}:${name} -> Function:service.cjs:run`,
        ),
      ),
      'Function:consumer.cjs:original -> Function:service.cjs:run',
      'Function:consumer.cjs:sibling -> Function:service.cjs:saved',
    ],
    ({ graph }) => {
      const imports = Array.from(
        graph.iterRelationshipsByType('IMPORTS'),
        (edge) => edge.sourceId + ' -> ' + edge.targetId,
      );
      expect(imports.sort()).toEqual([
        'File:app.cjs -> File:service.cjs',
        'File:app.cts -> File:service.cjs',
        'File:consumer.cjs -> File:forward.cjs',
        'File:forward.cjs -> File:service.cjs',
      ]);
    },
  );
});

it('uses the CommonJS assignment as a target and keeps a typed namespace signature', async () => {
  await assertCachedCalls(
    {
      'api.cts': `module.exports.run = (v: number) => v;
function cross() { return exports.run(); }
function extra() { return module.exports.run(1, 2); }
function generic() { return exports.run<number>(1); }
function shadow(exports: any) { return exports.run(); }
function masked(module: any) { return module.exports.run(); }
exports.run();
module.exports.run<number>(1);`,
      'typed.cts': `import * as exports from './lib.cjs';
function missing() { return exports.run(); }
function valid() { return exports.run(1); }
function extra() { return exports.run(1, 2); }`,
      'lib.cts': 'export function run(v: number) { return v; }',
    },
    [
      'File:api.cts -> Function:api.cts:run',
      'Function:api.cts:cross -> Function:api.cts:run',
      'Function:api.cts:extra -> Function:api.cts:run',
      'Function:typed.cts:valid -> Function:lib.cts:run',
    ],
    ({ graph, repoPath, usedWorkerPool }) => {
      // The rejected call on line 8 has the same caller and target as line 7.
      const direct = [...graph.iterRelationshipsByType('CALLS')].find(
        (edge) => edge.sourceId === 'File:api.cts',
      );
      expect(direct?.id).toEqual('rel:CALLS:File:api.cts->Function:api.cts:run:7:0:7:13');
      if (usedWorkerPool) return;
      // Supply the compiler's Node host after replay. Only the three source
      // files belong to the set of cached scopes.
      writeFixtureRepo(repoPath, {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            module: 'NodeNext',
            strict: true,
            noEmit: true,
            types: ['node'],
            typeRoots: [path.resolve(import.meta.dirname, '../../../../../node_modules/@types')],
          },
        }),
      });
      compilerReport(repoPath, [
        'api.cts:4:28 TS2347',
        'api.cts:8:0 TS2347',
        'typed.cts:2:36 TS2554',
        'typed.cts:4:41 TS2554',
      ]);
    },
  );
});
