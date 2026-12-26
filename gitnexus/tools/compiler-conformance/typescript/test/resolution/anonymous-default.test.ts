import assert from 'node:assert/strict';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { it } from '../../../support/fixtures.js';

for (const ext of ['js', 'ts']) {
  it(`resolves .${ext} anonymous default calls and attributes their bodies on replay`, async () => {
    const expressions = {
      factory: 'function () { return helper(); }',
      sequence: 'function* () { yield helper(); }',
      later: 'async function () { return helper(); }',
      stream: 'async function* () { yield helper(); }',
      arrow: '() => helper()',
    };
    const names = Object.keys(expressions);
    await assertCachedCalls(
      {
        ...Object.fromEntries(
          Object.entries(expressions).map(([name, value]) => [
            `${name}.${ext}`,
            `function helper() { return 1; }\nexport default ${value};`,
          ]),
        ),
        [`barrel.${ext}`]: "export { default as rebound } from './factory';",
        [`named.${ext}`]: 'export default function named() {}',
        [`choice.${ext}`]: 'export default Math.random() ? (() => 1) : (() => 2);',
        [`decoy.${ext}`]: 'export function make() {} export function items() {}',
        [`entry.${ext}`]: `import make from './factory';
import items from './sequence';
import soon from './later';
import values from './stream';
import next from './arrow';
import direct from './named';
import uncertain from './choice';
import { rebound } from './barrel';
export function run() { make(); items(); soon(); values(); next(); direct(); uncertain(); }
export function again() { rebound(); }
export function shadowed(make${ext === 'ts' ? ': () => void' : ''}) { make(); }`,
      },
      [
        ...names.flatMap((name) => [
          `Function:entry.${ext}:run -> Function:${name}.${ext}:default`,
          `Function:${name}.${ext}:default -> Function:${name}.${ext}:helper`,
        ]),
        `Function:entry.${ext}:run -> Function:named.${ext}:named`,
        `Function:entry.${ext}:again -> Function:factory.${ext}:default`,
      ],
      ({ graph }) => {
        const declarations = [...graph.iterNodes()].filter(
          ({ properties }) => properties.name === 'default',
        );
        assert.equal(declarations.length, names.length);
        for (const name of names) {
          const node = graph.getNode(`Function:${name}.${ext}:default`);
          assert.equal(node?.properties.startLine, 1);
          assert.equal(node?.properties.startColumn, 15);
        }
      },
    );
  });
}
