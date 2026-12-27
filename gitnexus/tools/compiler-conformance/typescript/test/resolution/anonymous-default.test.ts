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

it('preserves exact callers through an imported identifier used as the default export', async () => {
  const files: Record<string, string> = {};
  const expected: string[] = [];
  for (const ext of ['js', 'mjs', 'jsx', 'ts', 'mts', 'tsx']) {
    const source = ext + '/';
    const specifier = ext.replace('ts', 'js');
    files[source + 'pricing.' + ext] = 'export function total() { return 1; }';
    files[source + 'shipping.' + ext] = 'export function total() { return 9; }';
    files[source + 'index.' + ext] =
      `import { total as price } from './pricing.${specifier}'; export default (price);`;
    for (const name of ['cart', 'daily']) {
      files[source + name + '.' + ext] =
        `import price from './index.${specifier}'; export function ${name}() { return price(); }`;
      expected.push(
        `Function:${source}${name}.${ext}:${name} -> Function:${source}pricing.${ext}:total`,
      );
    }
    files[source + 'weekly.' + ext] =
      `import { daily } from './daily.${specifier}'; export function weekly() { return daily()*7; }`;
    expected.push(`Function:${source}weekly.${ext}:weekly -> Function:${source}daily.${ext}:daily`);
  }
  await assertCachedCalls(files, expected);
});
