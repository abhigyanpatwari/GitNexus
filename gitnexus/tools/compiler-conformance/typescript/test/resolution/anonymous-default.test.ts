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

it('distinguishes a default expression binding from a live re-export at a star collision', async () => {
  const files = {
    'source.mjs': 'export function f() { return 1; }',
    'one.mjs': "import { f } from './source.mjs'; export default (f);",
    'copy.mjs': "import { f } from './source.mjs'; export default f;",
    'two.mjs': "import { f } from './source.mjs'; export { f as default };",
    'a.mjs': "export { default as entry } from './one.mjs';",
    'b.mjs': "export { default as entry } from './two.mjs';",
    'c.mjs': "export { default as entry } from './copy.mjs';",
    'again.mjs': "export { default as entry } from './one.mjs';",
    'live.mjs': "export { f as entry } from './source.mjs';",
    'mixed.mjs': "export * from './a.mjs'; export * from './b.mjs';",
    'reverse.mjs': "export * from './b.mjs'; export * from './a.mjs';",
    'copies.mjs': "export * from './a.mjs'; export * from './c.mjs';",
    'same.mjs': "export * from './a.mjs'; export * from './again.mjs';",
    'sameLive.mjs': "export * from './live.mjs'; export * from './b.mjs';",
    'read.mjs': `import * as mixed from './mixed.mjs';
import * as reverse from './reverse.mjs';
import * as copies from './copies.mjs';
import * as same from './same.mjs';
import * as live from './sameLive.mjs';
import first from './one.mjs';
import second from './two.mjs';
export function ambiguous() { return mixed.entry?.(); }
export function reversed() { return reverse.entry?.(); }
export function copied() { return copies.entry?.(); }
export function diamond() { return same.entry(); }
export function forwarded() { return live.entry(); }
export function direct() { return first(); }
export function alias() { return second(); }`,
  };
  await assertCachedCalls(
    files,
    ['diamond', 'forwarded', 'direct', 'alias'].map(
      (name) => 'Function:read.mjs:' + name + ' -> Function:source.mjs:f',
    ),
    ({ resolutionOutcomes }) => {
      const collisions = resolutionOutcomes?.filter(
        (o) => o.kind === 'reexport-ambiguous' && o.name === 'entry',
      );
      assert.deepEqual(collisions?.map((o) => o.filePath).sort(), [
        'copies.mjs',
        'mixed.mjs',
        'reverse.mjs',
      ]);
    },
  );
});

it('keeps local default expressions distinct from live exports of the same declaration', async () => {
  const files: Record<string, string> = {
    'expr.mjs': 'export function f() { return 1; } export default f;',
    'arrow.mjs': 'export const f = () => 2; export default (f);',
    'chain.mjs': 'export function f() { return 5; } const x = f, y = x; export default y;',
    'wrapped.mjs':
      "import { memo } from './factory.mjs'; export function f() {} export default memo(f);",
    'factory.mjs': 'export function memo(value) { return value; }',
    'decl.mjs': 'export default function f() { return 3; } export { f };',
    'alias.mjs': 'function f() { return 4; } export { f, f as default };',
    'read.mjs': '',
  };
  const calls = ['File:wrapped.mjs -> Function:factory.mjs:memo'];
  for (const name of ['expr', 'arrow', 'chain', 'wrapped', 'decl', 'alias']) {
    files[name + '-a.mjs'] = `export { default as entry } from './${name}.mjs';`;
    files[name + '-b.mjs'] = `export { f as entry } from './${name}.mjs';`;
    files[name + '-both.mjs'] = `export * from './${name}-a.mjs'; export * from './${name}-b.mjs';`;
    files['read.mjs'] += `import * as ${name} from './${name}-both.mjs';
import ${name}Value from './${name}.mjs';
export function ${name}Star() { return ${name}.entry?.(); }
export function ${name}Direct() { return ${name}Value(); }
`;
    const target = ' -> Function:' + name + '.mjs:f';
    calls.push('Function:read.mjs:' + name + 'Direct' + target);
    if (name === 'decl' || name === 'alias')
      calls.push('Function:read.mjs:' + name + 'Star' + target);
  }
  await assertCachedCalls(files, calls, ({ resolutionOutcomes }) => {
    const conflicts = resolutionOutcomes?.filter(
      (o) => o.kind === 'reexport-ambiguous' && o.name === 'entry',
    );
    assert.deepEqual(conflicts?.map((o) => o.filePath).sort(), [
      'arrow-both.mjs',
      'chain-both.mjs',
      'expr-both.mjs',
      'wrapped-both.mjs',
    ]);
  });
});
