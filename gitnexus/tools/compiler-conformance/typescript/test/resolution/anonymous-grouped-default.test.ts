import assert from 'node:assert/strict';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { it } from '../../../support/fixtures.js';

for (const ext of ['js', 'ts']) {
  it(`tracks .${ext} default callback flow through grouping without exporting nested functions`, async () => {
    const annotation = ext === 'ts' ? ': () => void' : '';
    const entry = `Function:entry.${ext}`;
    const invoke = `Function:invoke.${ext}:default`;
    const grouped = `Function:grouped.${ext}:default`;
    const sequence = `Function:sequence.${ext}:default`;
    await assertCachedCalls(
      {
        [`invoke.${ext}`]: `export default function (fn${annotation}) { fn(); }`,
        [`grouped.${ext}`]: `export default (((fn${annotation}) => fn()));`,
        [`sequence.${ext}`]: 'export default (/* outer */ ((function* () { yield 1; })));',
        [`local.${ext}`]:
          'const ordinary = (function () {}); export function run() { ordinary(); }',
        [`computed.${ext}`]: 'export default (function () { return 1; })();',
        [`decoy.${ext}`]: 'export function fire() {} export function other() {}',
        [`entry.${ext}`]: `import direct from './invoke';
import wrapped from './grouped';
import items from './sequence';
function fire() {}
function other() {}
export function main() { direct(fire); wrapped(other); items(); }`,
      },
      [
        `${entry}:main -> ${invoke}`,
        `${entry}:main -> ${grouped}`,
        `${entry}:main -> ${sequence}`,
        `${invoke} -> ${entry}:fire`,
        `${grouped} -> ${entry}:other`,
        `Function:local.${ext}:run -> Function:local.${ext}:ordinary`,
        // The file calls this function. Its numeric result is the default export.
        `File:computed.${ext} -> Function:computed.${ext}:fn@0:16`,
      ],
      ({ graph }) => {
        assert.equal(graph.getNode(grouped)?.properties.startColumn, 17);
        assert.equal(graph.getNode(sequence)?.properties.startColumn, 30);
        assert.equal(graph.getNode(`Function:local.${ext}:default`), undefined);
        assert.equal(graph.getNode(`Function:computed.${ext}:default`), undefined);
      },
    );
  });
}
