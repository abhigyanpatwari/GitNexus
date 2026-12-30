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

it('keeps the binding of a copied callable across local aliases and stars', async () => {
  const files = {
    'live.mjs': `export function f() { return 1; }
const x = f;
export { x as default, x as same, x as another };`,
    'snapshot.mjs': `export function f() { return 2; }
const x = f;
export { x as same };
export default x;`,
    'one.mjs': "export { default as entry } from './live.mjs';",
    'two.mjs': "export { same as entry } from './live.mjs';",
    'three.mjs': "export { another as entry } from './live.mjs';",
    'original.mjs': "export { f as entry } from './live.mjs';",
    'same.mjs':
      "export * from './one.mjs'; export * from './two.mjs'; export * from './three.mjs';",
    'different.mjs': "export * from './one.mjs'; export * from './original.mjs';",
    'expression.mjs': "export { default as entry } from './snapshot.mjs';",
    'copy.mjs': "export { same as entry } from './snapshot.mjs';",
    'distinct.mjs': "export * from './expression.mjs'; export * from './copy.mjs';",
    'wrapped.mjs': `function Foo() {}
function memo(value) { return () => 3; }
const wrapped = memo(Foo), x = wrapped;
export { x as default, x as same };`,
    'read.mjs': `import value from './live.mjs';
import * as same from './same.mjs';
import * as different from './different.mjs';
import * as distinct from './distinct.mjs';
import { same as wrapped } from './wrapped.mjs';
export function direct() { return value(); }
export function diamond() { return same.entry(); }
export function original() { return different.entry?.(); }
export function opaque() { return wrapped(); }
export function expression() { return distinct.entry?.(); }`,
  };
  await assertCachedCalls(
    files,
    [
      'Function:read.mjs:direct -> Function:live.mjs:f',
      'Function:read.mjs:diamond -> Function:live.mjs:f',
      'File:wrapped.mjs -> Function:wrapped.mjs:memo',
      'Function:read.mjs:opaque -> Function:wrapped.mjs:memo.fn@1:30',
    ],
    ({ resolutionOutcomes }) => {
      const conflicts = resolutionOutcomes?.filter(
        (o) => o.kind === 'reexport-ambiguous' && o.name === 'entry',
      );
      assert.deepEqual(conflicts?.map((o) => o.filePath).sort(), ['different.mjs', 'distinct.mjs']);
    },
  );
});

it('selects an exported expression at evaluation, never a displaced callable', async () => {
  const start = 'let f = () => 1; function next() { return 2; } ';
  await assertCachedCalls(
    {
      'source.mjs': 'export function replacement() { return 3; }',
      'before.mjs': start + 'f = next; export default (f); f = () => 4;',
      'after.mjs': start + 'export default f; f = next;',
      'shadow.mjs': start + '{ let f; f = next; } export default f;',
      'imported.mjs': `import { replacement as value } from './source.mjs';
let f = () => 1; f = value; export default f;`,
      'saved.mjs': `import { replacement as value } from './source.mjs';
let f = value; export default f; f = () => 4;`,
      'local.mjs': start + 'const saved = f; export default saved; f = next;',
      'dynamic.mjs': start + 'if (Date.now()) f = next; export default f;',
      'pattern.mjs': start + '({ f } = { f: next }); export default f;',
      'opaque.mjs': start + 'f = () => 4; export default f;',
      'hoisted.mjs': 'function next() { return 2; } f = next; var f = () => 1; export default f;',
      'early.mjs': 'export default f; var f = () => 1;',
      'uninitialized.mjs': 'const saved = f; var f = () => 1; export default saved;',
      'read.mjs': `import before from './before.mjs';
import after from './after.mjs';
import shadow from './shadow.mjs';
import imported from './imported.mjs';
import saved from './saved.mjs';
import local from './local.mjs';
import dynamic from './dynamic.mjs';
import pattern from './pattern.mjs';
import opaque from './opaque.mjs';
import hoisted from './hoisted.mjs';
import early from './early.mjs';
import uninitialized from './uninitialized.mjs';
export function replaced() { return before(); }
export function retained() { return after(); }
export function unrelated() { return shadow(); }
export function remote() { return imported(); }
export function copy() { return saved(); }
export function alias() { return local(); }
export function initialized() { return hoisted(); }
export function unknown() { dynamic(); pattern(); opaque(); early?.(); uninitialized?.(); }`,
    },
    [
      'Function:read.mjs:replaced -> Function:before.mjs:next',
      'Function:read.mjs:retained -> Function:after.mjs:f',
      'Function:read.mjs:unrelated -> Function:shadow.mjs:f',
      'Function:read.mjs:remote -> Function:source.mjs:replacement',
      'Function:read.mjs:copy -> Function:source.mjs:replacement',
      'Function:read.mjs:alias -> Function:local.mjs:f',
      'Function:read.mjs:initialized -> Function:hoisted.mjs:f',
    ],
  );
});

it('copies the current value of a redeclared var at a default export', async () => {
  const prefix = 'let f=()=>1; var next; ';
  const init = 'var next=()=>2; ';
  const copy = 'f=next; ';
  const snapshot = 'export default f;';
  await assertCachedCalls(
    {
      'early.mjs': prefix + copy + snapshot + init,
      'between.mjs': prefix + copy + init + snapshot,
      'direct.mjs': 'var next; export default next; ' + init,
      'laterBlock.mjs': 'var next; export default next; {' + init + '}',
      'skipped.mjs': 'if(false){' + init + '} export default next;',
      'eagerBlock.mjs': prefix + 'if(true){' + init + '} ' + copy + snapshot,
      'live.mjs': 'var next; export {next as default}; ' + init,
      'frozen.mjs': 'var next; const saved=next; ' + init + 'export {saved as default};',
      'available.mjs':
        'var next; ' + init + 'const saved=next; export {saved as default}; next=()=>3;',
      'before.mjs': prefix + init + copy + snapshot,
      'grouped.mjs': 'var next,next=()=>2; let f=()=>1; f=next; export default f;',
      'declared.mjs': 'let f=()=>1; f=next; export default f; function next(){return 2}',
      'main.mjs': `import early from './early.mjs';
import between from './between.mjs';
import direct from './direct.mjs';
import laterBlock from './laterBlock.mjs';
import skipped from './skipped.mjs';
import eagerBlock from './eagerBlock.mjs';
import live from './live.mjs';
import frozen from './frozen.mjs';
import available from './available.mjs';
import before from './before.mjs';
import grouped from './grouped.mjs';
import declared from './declared.mjs';
export function ready(){return before()+grouped()+declared()+eagerBlock()+live()+available()}
export function absent(){early?.();between?.();direct?.();laterBlock?.();skipped?.();frozen?.()}`,
    },
    ['before', 'grouped', 'declared', 'eagerBlock', 'live', 'available'].map(
      (file) => 'Function:main.mjs:ready -> Function:' + file + '.mjs:next',
    ),
  );
});

it('keeps eager writes after a default snapshot separate from callable bodies', async () => {
  const start = 'let f = () => 1; function next() { return 2; } ';
  const later = 'if (Date.now()) f = next;';
  await assertCachedCalls(
    {
      'branch.mjs': 'function f() {} function next() {} export default f; ' + later,
      'typed.mts': start + 'export default f; ' + later,
      'loop.mjs': start + 'export default f; for (f of [next]) {}',
      'pattern.mjs': start + 'export default f; { ({ f } = { f: next }); }',
      'saved.mjs': start + 'const saved = f; ' + later + ' export default saved;',
      'replace.mjs': start + 'f = next; export default f; ' + later,
      'copied.mjs':
        'let f = () => 1, next = () => 2; f = next; export default f; if (Date.now()) next = () => 3;',
      'initialized.mjs':
        'let f = () => 1; var next = () => 2; f = next; next = () => 3; export default f;',
      'block.mjs':
        start + 'export default f; if (Date.now()) { function change() { f = next; } change(); }',
      'early.mjs': 'let f = () => 1; f = next; export default f; var next = () => 2;',
      'prior.mjs':
        'let f = () => 1, next = () => 2; change(); f = next; export default f; function change() { next = () => 3; }',
      'before.mjs': start + later + ' export default f;',
      'hoisted.mjs': start + 'change(); export default f; export function change() { f = next; }',
      'closure.mts': 'const change = () => { f = next; }; ' + start + 'change(); export default f;',
      'entry.mts': `import branch from './branch.mjs';
import typed from './typed.mjs';
import loop from './loop.mjs';
import pattern from './pattern.mjs';
import saved from './saved.mjs';
import replace from './replace.mjs';
import copied from './copied.mjs';
import initialized from './initialized.mjs';
import block from './block.mjs';
import prior from './prior.mjs';
import early from './early.mjs';
import before from './before.mjs';
import hoisted from './hoisted.mjs';
import closure from './closure.mjs';
export function retained() { branch(); typed(); loop(); pattern(); saved(); replace(); copied(); initialized(); block(); }
export function uncertain() { before(); hoisted(); closure(); early?.(); prior(); }`,
    },
    [
      ...['branch.mjs', 'typed.mts', 'loop.mjs', 'pattern.mjs', 'saved.mjs', 'block.mjs'].map(
        (file) => 'Function:entry.mts:retained -> Function:' + file + ':f',
      ),
      ...['replace.mjs', 'copied.mjs', 'initialized.mjs'].map(
        (file) => 'Function:entry.mts:retained -> Function:' + file + ':next',
      ),
      'File:prior.mjs -> Function:prior.mjs:change',
      'File:block.mjs -> Function:block.mjs:change',
      'File:hoisted.mjs -> Function:hoisted.mjs:change',
      'File:closure.mts -> Function:closure.mts:change',
    ],
  );
});

it('preserves a default snapshot across a cycle without guessing live calls', async () => {
  await assertCachedCalls(
    {
      'live.mjs': `import { current, early } from './cycle.mjs';
export function f() { return 1; }
function next() { return 2; }
export default f;
f = next;
export function read() { return [early, current()]; }`,
      'cycle.mjs': `import snapshot, { f } from './live.mjs';
export const early = f();
export function current() { return f(); }
export function original() { return snapshot(); }`,
      'forward.mjs': `import copy, { f as live } from './live.mjs';
export default live;
export { copy, live as changed };`,
      'typed.mts': `import snapshot, { f } from './live.mjs';
import * as ns from './live.mjs';
const saved = f, viaNamespace = ns.f;
export function uncertain() { f(); saved(); viaNamespace(); ns.f(); }
export function original() { return snapshot(); }`,
      'Widget.vue': `<script setup lang="ts">
import snapshot, { f } from './live.mjs';
import * as ns from './live.mjs';
function uncertain() { f(); ns.f(); }
function original() { return snapshot(); }
</script>`,
      'read.mjs': `import indirect, { copy, changed } from './forward.mjs';
import * as ns from './forward.mjs';
const saved = changed, member = ns.changed, stable = copy;
export function live() { indirect(); saved(); member(); ns.changed(); }
export function retained() { return stable(); }
export function original() { return ns.copy(); }
export function shadow(changed) { return changed(); }`,
    },
    [
      'Function:live.mjs:read -> Function:cycle.mjs:current',
      'Function:cycle.mjs:original -> Function:live.mjs:f',
      'Function:typed.mts:original -> Function:live.mjs:f',
      'Function:Widget.vue:original -> Function:live.mjs:f',
      'Function:read.mjs:retained -> Function:live.mjs:f',
      'Function:read.mjs:original -> Function:live.mjs:f',
    ],
  );
});

it('does not select another star when a default expression has no declaration', async () => {
  await assertCachedCalls(
    {
      'source.mjs': 'export function Foo() { return 1; } export function other() {}',
      'opaque.mjs': `import { Foo } from './source.mjs';
function wrap(value) { return () => 2; }
export default wrap(Foo);`,
      'copy.mjs': "export { default as value } from './opaque.mjs';",
      'unknown.mjs': "export { value as entry } from './copy.mjs';",
      'known.mjs': "export { Foo as entry, other } from './source.mjs';",
      'joined.mjs': `export * from './known.mjs';
export * from './unknown.mjs';
export * from './loop.mjs';`,
      'loop.mjs': "export * from './joined.mjs';",
      'override.mjs': "export * from './joined.mjs'; export { Foo as entry } from './source.mjs';",
      'read.mjs': `import * as joined from './joined.mjs';
import * as loop from './loop.mjs';
import * as override from './override.mjs';
export function absent() { joined.entry?.(); loop.entry?.(); }
export function selected() { return override.entry(); }
export function unrelated() { return loop.other(); }`,
    },
    [
      'File:opaque.mjs -> Function:opaque.mjs:wrap',
      'Function:read.mjs:selected -> Function:source.mjs:Foo',
      'Function:read.mjs:unrelated -> Function:source.mjs:other',
    ],
  );
});

it('distinguishes a wrapper returning its own closure from a component alias', async () => {
  await assertCachedCalls(
    {
      'factory.mjs':
        "export function memo(value) { return function wrapped() { return 'wrapped'; } }",
      'local.mjs': `function memo(value) { return () => 'wrapped'; }
function Foo() { return 'original'; }
const x = memo(Foo);
export { x as default, x as same, Foo as original };`,
      'remote.mjs': `import { memo } from './factory.mjs';
export function Foo() {}
export default memo(Foo);`,
      'member.mjs': `import * as React from './factory.mjs';
export function Foo() {}
export default React.memo(Foo);`,
      'stable.mjs': `import { memo } from './factory.mjs';
export function Foo() {}
memo(Foo);
export default Foo;`,
      'nested.mjs': `import { memo } from './factory.mjs';
function Foo() {}
function forwardRef(value) { return Math.random() ? value : () => 1; }
export default forwardRef(memo(Foo));`,
      'mutable.mjs': `export function memo(value) { return () => 0; }
memo = value => () => 1;`,
      'changed.mjs': `import { memo } from './mutable.mjs';
function Foo() {}
export default memo(Foo);`,
      'a.mjs': "export { default as entry } from './local.mjs';",
      'b.mjs': "export { same as entry } from './local.mjs';",
      'c.mjs': "export { original as entry } from './local.mjs';",
      'same.mjs': "export * from './a.mjs'; export * from './b.mjs';",
      'other.mjs': "export * from './a.mjs'; export * from './c.mjs';",
      'read.mjs': `import chosen, { original } from './local.mjs';
import remote from './remote.mjs';
import member from './member.mjs';
import stable from './stable.mjs';
import nested from './nested.mjs';
import changed from './changed.mjs';
import * as same from './same.mjs';
import * as other from './other.mjs';
export function local() { return chosen(); }
export function named() { return original(); }
export function renamed() { return same.entry(); }
export function ambiguous() { return other.entry?.(); }
export function imported() { return remote(); }
export function qualified() { return member(); }
export function uncertain() { return nested(); }
export function unstable() { return changed(); }
export function unaffected() { return stable(); }`,
    },
    [
      'File:local.mjs -> Function:local.mjs:memo',
      'File:remote.mjs -> Function:factory.mjs:memo',
      'File:member.mjs -> Function:factory.mjs:memo',
      'File:stable.mjs -> Function:factory.mjs:memo',
      'File:nested.mjs -> Function:factory.mjs:memo',
      'File:nested.mjs -> Function:nested.mjs:forwardRef',
      'Function:read.mjs:local -> Function:local.mjs:memo.fn@0:30',
      'Function:read.mjs:named -> Function:local.mjs:Foo',
      'Function:read.mjs:renamed -> Function:local.mjs:memo.fn@0:30',
      'Function:read.mjs:imported -> Function:factory.mjs:memo.wrapped@0:37',
      'Function:read.mjs:qualified -> Function:factory.mjs:memo.wrapped@0:37',
      'Function:read.mjs:unaffected -> Function:stable.mjs:Foo',
    ],
    ({ resolutionOutcomes }) => {
      const conflicts = resolutionOutcomes?.filter(
        (o) => o.kind === 'reexport-ambiguous' && o.name === 'entry',
      );
      assert.deepEqual(
        conflicts?.map((o) => o.filePath),
        ['other.mjs'],
      );
    },
  );
});

it('checks project-defined wrappers before publishing an argument as the result', async () => {
  await assertCachedCalls(
    {
      'factory.mjs': `export function memo(value) { return () => 'other'; }
export const identity = value => value;`,
      'arrow.mjs': `const memo = value => () => 'other';
export function Foo() { return 'original'; }
export default memo(Foo);`,
      'inline.mjs': `function memo(value) { return () => 'other'; }
const x = memo(() => 'original');
export default x;`,
      'class.mjs': `function memo(value) { return () => 'other'; }
export class Foo {}
const x = memo(Foo);
export default x;`,
      'member.mjs': `const React = {memo(value) { return globalThis.keep ? value : () => 'other'; }};
export function Foo() { return 'original'; }
export default React.memo(Foo);`,
      'object.mjs': `const React = {memo(value) { return value; }};
export function Foo() { return 'original'; }
export default React.memo(Foo);`,
      'dynamic.mjs': `export function Foo() { return 'original'; }
function memo(value) { return globalThis.keep ? value : () => 'other'; }
export default memo(Foo);`,
      'identity.mjs': `import { identity as memo } from './factory.mjs';
export function Foo() { return 'original'; }
export default memo(Foo);`,
      'picked.mjs': `const source = {memo(value) { return globalThis.keep ? value : () => 'other'; }};
const memo = source.memo;
export function Foo() { return 'original'; }
export default memo(Foo);`,
      'alias.mjs': `import { memo } from './factory.mjs';
export function Foo() { return 'original'; }
const x = memo(Foo), y = x;
export { x as same, y as default };`,
      'input.mjs': `import { memo } from './factory.mjs';
import { Foo } from './alias.mjs';
const x = memo(Foo);
export { x as default, x as same };`,
      'bare.mjs': `import { memo } from './factory.mjs';
export default memo(() => 'original');`,
      'read.mjs': `import arrow from './arrow.mjs';
import inline from './inline.mjs';
import instance from './class.mjs';
import identity from './identity.mjs';
import picked from './picked.mjs';
import member from './member.mjs';
import object from './object.mjs';
import dynamic from './dynamic.mjs';
import * as alias from './alias.mjs';
import input, { same } from './input.mjs';
import bare from './bare.mjs';
export function separate() { return alias.Foo(); }
export function named() { return alias.same(); }
export function exported() { return input(); }
export function copied() { return same(); }
export function direct() { return bare(); }
export function replaced() { return arrow(); }
export function argument() { return inline(); }
export function constructed() { return instance(); }
export function unchanged() { return identity(); }
export function transparent() { return object(); }
export function unknown() { return [member(), dynamic(), picked()]; }`,
    },
    [
      ...['arrow', 'class', 'dynamic', 'inline'].map(
        (name) => `File:${name}.mjs -> Function:${name}.mjs:memo`,
      ),
      ...['alias', 'bare', 'input'].map((name) => `File:${name}.mjs -> Function:factory.mjs:memo`),
      'File:member.mjs -> Method:member.mjs:React.memo#1',
      'File:object.mjs -> Method:object.mjs:React.memo#1',
      'File:identity.mjs -> Function:factory.mjs:identity',
      'File:picked.mjs -> Method:picked.mjs:source.memo#1',
      'Function:read.mjs:argument -> Function:inline.mjs:memo.fn@0:30',
      'Function:read.mjs:constructed -> Function:class.mjs:memo.fn@0:30',
      'Function:read.mjs:replaced -> Function:arrow.mjs:memo.fn@0:22',
      'Function:read.mjs:separate -> Function:alias.mjs:Foo',
      'Function:read.mjs:unchanged -> Function:identity.mjs:Foo',
      'Function:read.mjs:transparent -> Function:object.mjs:Foo',
      ...['copied', 'direct', 'exported', 'named'].map(
        (name) => `Function:read.mjs:${name} -> Function:factory.mjs:memo.fn@0:37`,
      ),
    ],
  );
});

it('checks the returned closure signature through direct, saved and namespace imports', async () => {
  await assertCachedCalls(
    {
      'factory.ts':
        'export function memo(v:() => string){return function wrapped(flag:string){return flag}}',
      'source.ts': `import { memo } from './factory';
export function Foo() { return 'original'; }
export default memo(Foo);`,
      'read.ts': `import chosen, { Foo } from './source';
import * as ns from './source';
const saved = chosen, alias = saved, other = ns.default;
export function direct() { return chosen('ok'); }
export function member() { return ns.default('ok'); }
export function copied() { return alias('ok'); }
export function qualified() { return other('ok'); }
export function original() { return Foo(); }
export function empty() { return chosen(); }
export function missing() { return ns.default(); }
export function invalid() { return alias(1); }
export function invalidMember() { return other(1); }`,
    },
    [
      'File:source.ts -> Function:factory.ts:memo',
      'Function:read.ts:original -> Function:source.ts:Foo',
      ...['direct', 'member', 'copied', 'qualified'].map(
        (name) => 'Function:read.ts:' + name + ' -> Function:factory.ts:memo.wrapped@0:44',
      ),
    ],
  );
});

it('keeps independent defaults of import assignments distinct through star exports', async () => {
  const publish = "import api = require('./api.cjs'); export default api;";
  const files = {
    'api.cts': 'export function run() {}',
    'first.mts': publish,
    'second.mts': publish,
    'left.mts': "export {default as choice} from './first.mjs';",
    'right.mts': "export {default as choice} from './second.mjs';",
    'same.mts': "export {default as choice} from './first.mjs';",
    'diamond.mts': "export * from './left.mjs'; export * from './same.mjs';",
    'ambiguous.mts': "export * from './left.mjs'; export * from './right.mjs';",
    'reverse.mts': "export * from './right.mjs'; export * from './left.mjs';",
    'read.mts': `import * as one from './diamond.mjs';
import * as two from './ambiguous.mjs';
import * as reverse from './reverse.mjs';
import direct from './first.mjs';
export function allowed() { return one.choice.run(); }
export function conflict() { return two.choice.run(); }
export function reversed() { return reverse.choice.run(); }
export function selected() { return direct.run(); }`,
  };
  await assertCachedCalls(
    files,
    ['allowed', 'selected'].map((name) => 'Function:read.mts:' + name + ' -> Function:api.cts:run'),
    ({ resolutionOutcomes }) => {
      const collisions = resolutionOutcomes?.filter(
        (o) => o.kind === 'reexport-ambiguous' && o.name === 'choice',
      );
      assert.deepEqual(collisions?.map((o) => o.filePath).sort(), ['ambiguous.mts', 'reverse.mts']);
    },
  );
});
