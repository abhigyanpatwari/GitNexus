import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const ext of ['ts', 'js']) {
  test('object callables keep exact keys through parentheses and escapes in .' + ext, async () => {
    const lib = 'registry.' + ext;
    const app = 'consumer.' + ext;
    const fn = 'Function:' + lib + ':';
    await assertCachedCalls(
      {
        [lib]: String.raw`function left() {}
function right() {}
export const service = {
  open: (((/* inner */ () => left()))),
  'close': (function () { right(); }),
  g\u006f: (() => left()),
  're\u0061d': () => left(),
  '\u0078': function invoke() { right(); },
  'fi\x6ed': (() => right()),
  "a\x62": () => left(),
  a: () => right(),
  re: () => right(),
  count: ((42)),
};
export const other = { open: (() => right()) };
const runtimeKey = String(Math.random());
export const dynamic = { [runtimeKey]: (() => {}), [runtimeKey + 'suffix']: () => {} };
export function local() { service.open(); service.go(); service.read(); service.re(); }`,
        [app]: `import { service, other, dynamic } from './registry';
export function use() {
  service.open(); other.open(); service.close(); service.x(); service.find();
  service.ab(); service.a();
  dynamic.runtimeKey();
}`,
      },
      [
        fn + 'service.open -> ' + fn + 'left',
        fn + 'service.close -> ' + fn + 'right',
        fn + 'service.go -> ' + fn + 'left',
        fn + 'service.read -> ' + fn + 'left',
        fn + 'service.x -> ' + fn + 'right',
        fn + 'service.find -> ' + fn + 'right',
        fn + 'service.ab -> ' + fn + 'left',
        fn + 'service.a -> ' + fn + 'right',
        'Function:' + app + ':use -> ' + fn + 'service.ab',
        'Function:' + app + ':use -> ' + fn + 'service.a',
        fn + 'service.re -> ' + fn + 'right',
        fn + 'other.open -> ' + fn + 'right',
        fn + 'local -> ' + fn + 'service.open',
        fn + 'local -> ' + fn + 'service.go',
        fn + 'local -> ' + fn + 'service.read',
        fn + 'local -> ' + fn + 'service.re',
        'Function:' + app + ':use -> ' + fn + 'service.open',
        'Function:' + app + ':use -> ' + fn + 'other.open',
        'Function:' + app + ':use -> ' + fn + 'service.close',
        'Function:' + app + ':use -> ' + fn + 'service.x',
        'Function:' + app + ':use -> ' + fn + 'service.find',
      ],
      ({ graph }) => {
        const nodes = [...graph.iterNodes()];
        const properties = nodes.filter((node) => node.label === 'Property');
        assert.deepEqual(
          properties.map((node) => node.id),
          ['Property:' + lib + ':service.count'],
        );
        const functions = nodes.filter(
          (node) => node.label === 'Function' && node.properties.filePath === lib,
        );
        assert.deepEqual(
          functions.map((node) => node.id).sort(),
          [
            'left',
            'local',
            'other.open',
            'right',
            'service.a',
            'service.ab',
            'service.close',
            'service.find',
            'service.go',
            'service.open',
            'service.re',
            'service.read',
            'service.x',
          ].map((name) => fn + name),
        );
      },
    );
  });

  test('grouped named expressions belong to their static pair in .' + ext, async () => {
    const lib = 'actions.' + ext;
    const app = 'use.' + ext;
    const fn = 'Function:' + lib + ':';
    const caller = 'Function:' + app + ':use';
    const members = ['direct.run', 'grouped.run', 'quoted.run', 'escaped.run'];
    await assertCachedCalls(
      {
        [lib]: String.raw`function task() {}
export const direct = { run: function named() { task(); } };
export const grouped = { run: (function named() { task(); }) };
export const quoted = { 'r\u0075n': ((function named() { task(); })) };
export const escaped = { r\u0075n: (function named() { task(); }) };
const runtimeKey = String(Math.random());
export const dynamic = { [runtimeKey]: (function privateKey() {}) };`,
        [app]: `import { direct, grouped, quoted, escaped, dynamic } from './actions';
export function use() {
  direct.run(); grouped.run(); quoted.run(); escaped.run();
  dynamic.runtimeKey();
}`,
      },
      members.flatMap((member) => [
        fn + member + ' -> ' + fn + 'task',
        caller + ' -> ' + fn + member,
      ]),
      ({ graph }) => {
        const nodes = [...graph.iterNodes()].filter(
          (node) =>
            node.properties.filePath === lib && ['Function', 'Property'].includes(node.label),
        );
        assert.deepEqual(
          nodes.map((node) => node.id).sort(),
          [...members, 'task'].map((name) => fn + name).sort(),
        );
      },
    );
  });

  test('a private function name selects only its own unshadowed body in .' + ext, async () => {
    const file = 'recursion.' + ext;
    const fn = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        [file]: String.raw`function named() {}
const direct = { run: function named(again=false) { if (again) named(); } };
const grouped = { 'r\u0075n': (function n\u0061med(again=false) { if (again) named(); }) };
const shadow = { run: (function named(named = () => {}) { named(); }) };
const alias = (function named(again=false) { if (again) named(); });
export function use() {
  direct.run(); grouped.run(); shadow.run(); alias(); named();
}`,
      },
      [
        ...['direct.run', 'grouped.run', 'alias'].map((name) => fn + name + ' -> ' + fn + name),
        ...['direct.run', 'grouped.run', 'shadow.run', 'alias', 'named'].map(
          (name) => fn + 'use -> ' + fn + name,
        ),
      ],
      ({ graph }) => {
        const named = [...graph.iterNodes()].filter(
          (node) => node.label === 'Function' && node.properties.name === 'named',
        );
        assert.deepEqual(
          named.map((node) => node.id),
          [fn + 'named'],
        );
      },
    );
  });

  test('a property call keeps its arguments without invoking the receiver in .' + ext, async () => {
    const file = 'lookup.' + ext;
    const fn = 'Function:' + file + ':';
    const branches = ['unknown', 'grouped', 'optional', 'fixed', 'direct'];
    await assertCachedCalls(
      {
        [file]: `function leaf(v){return v}
function side(){return 1}
function unknown(fn, key){return fn[key](side())}
function grouped(fn, key){return (fn[key])(side())}
function optional(fn, key){return fn?.[key]?.(side())}
function fixed(fn){return fn['other'](side())}
function direct(fn){return fn(side())}
export function main(key){return unknown(leaf,key)+grouped(leaf,key)+optional(leaf,key)+fixed(leaf)+direct(leaf)}`,
      },
      [
        ...branches.flatMap((name) => [
          fn + name + ' -> ' + fn + 'side',
          fn + 'main -> ' + fn + name,
        ]),
        fn + 'direct -> ' + fn + 'leaf',
      ],
      ({ graph }) => {
        const targets = [...graph.iterRelationshipsByType('CALLS')].filter(
          (edge) => edge.targetId === fn + 'leaf',
        );
        assert.deepEqual(
          targets.map((edge) => edge.sourceId),
          [fn + 'direct'],
        );
      },
    );
  });
}
