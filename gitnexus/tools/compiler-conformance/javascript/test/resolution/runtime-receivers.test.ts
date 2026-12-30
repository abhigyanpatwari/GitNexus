import { compilerReport } from '../../../typescript/compiler-report.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileResultsFixture } from '../../../../../test/helpers/file-results-fixture.js';
import { bundledParseWorker } from '../../../bundled-worker.mjs';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { locatedCalls } from '../../../native/graph.mjs';
import { comparePublishedCalls } from '../../../typescript/check.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { javascriptReport } from '../../compiler-report.mjs';

it('preserves separate callers for repeated prototype bodies', async () => {
  const sink = 'class Sink { static hit() { return 1; } static again() { return 2; } }';
  const prelude = sink + '\nexport function Desk() {}';
  const files = {
    'twins.js': `${prelude}
Desk.prototype.run = function() { return Sink.hit(); };
Desk.prototype.run = function() { return Sink.again(); };`,
    'literal.js': `${prelude}
Desk.prototype['r\\u0075n'] = function() { return Sink.hit(); };
Desk.prototype[\`run\`] = () => Sink.again();`,
    'escaped.js': `${prelude}
Desk.prototype.r\\u0075n = function() { return Sink.hit(); };
Desk.prototype.run = () => Sink.again();`,
    'mixed.js': `${prelude}
D\\u0065sk.prototype.run = () => Sink.hit();
Desk.prototype.run = () => Sink.again();`,
    'keyword.js': `${prelude}
Desk.pr\\u006ftotype.run = function() { return Sink.hit(); };
Desk.\\u{70}rototyp\\u0065['run'] = () => Sink.again();`,
    'nested-keyword.js': `${prelude}
export function attach() {
  Desk.pr\\u006ftotype.run = () => Sink.hit();
  Desk.\\u0070rototype.run = () => Sink.again();
}`,
    'dotted.js': `${prelude}
Desk.prototype['a.b'] = () => Sink.hit();
Desk.prototype.b = () => Sink.again();`,
    'encoded.js': `${prelude}
Desk.prototype['[Symbol.iterator]'] = () => Sink.hit();
Desk.prototype['first\\x2elast'] = () => Sink.again();`,
    'sameLine.js': `${prelude}
Desk.prototype.run = () => Sink.hit(); Desk.prototype.run = () => Sink.again();`,
    'ifelse.js': `${prelude}
if (Math.random()) Desk.prototype.run = () => Sink.hit();
else Desk.prototype.run = () => Sink.again();`,
    'nested.js': `${prelude}
export function attach() {
  Desk.prototype.run = () => Sink.hit();
  Desk.prototype.run = () => Sink.again();
}`,
    'library.js': 'export class External { run() { return 0; } }',
    'foreign.js': `${prelude}
import { External } from './library.js';
External.prototype.run = () => Sink.hit();
External.prototype.run = () => Sink.again();`,
    'field.js': `${sink}
export class Desk { run = () => Sink.hit(); }
Desk.prototype.run = () => Sink.again();
/** @param {Desk} desk */
export function invoke(desk) { return desk.run(); }`,
  };
  const bodies = [
    ['twins.js', 'Desk.run', 'Desk.run@3:0', 'Function'],
    ['literal.js', 'Desk.run', 'Desk.run@3:0', 'Function'],
    ['escaped.js', 'Desk.run', 'Desk.run@3:0', 'Function'],
    ['mixed.js', 'Desk.run', 'Desk.run@3:0', 'Function'],
    ['keyword.js', 'Desk.run', 'Desk.run@3:0', 'Function'],
    ['nested-keyword.js', 'attach.run@3:2', 'attach.run@4:2', 'Function'],
    ['dotted.js', 'Desk.a.b', 'Desk.b', 'Function'],
    ['encoded.js', 'Desk.["[Symbol.iterator]"]', 'Desk.first.last', 'Function'],
    ['sameLine.js', 'Desk.run', 'Desk.run@2:39', 'Function'],
    ['ifelse.js', 'Desk.run', 'Desk.run@3:5', 'Function'],
    ['nested.js', 'attach.run@3:2', 'attach.run@4:2', 'Function'],
    ['foreign.js', 'run', 'run@4:0', undefined],
    ['field.js', 'Desk.run', 'Desk.run@2:0', 'Class'],
  ] as const;
  const calls = bodies.flatMap(([file, first, second]) => [
    `Method:${file}:${first} -> Method:${file}:Sink.hit#0`,
    `Method:${file}:${second} -> Method:${file}:Sink.again#0`,
  ]);
  calls.push('Function:field.js:invoke -> Method:field.js:Desk.run');
  await assertCachedCalls(files, calls, ({ repoPath, usedWorkerPool, graph }) => {
    const owners = Array.from(graph.iterRelationshipsByType('HAS_METHOD'))
      .filter(
        (edge) =>
          edge.sourceId.endsWith(':Desk') || edge.targetId.startsWith('Method:foreign.js:run'),
      )
      .map((edge) => edge.sourceId + ' -> ' + edge.targetId);
    const expected = bodies.flatMap(([file, first, second, owner]) =>
      owner ? [first, second].map((name) => `${owner}:${file}:Desk -> Method:${file}:${name}`) : [],
    );
    assert.deepEqual(owners.sort(), expected.sort());
    if (!usedWorkerPool) return;
    const report = javascriptReport({
      root: repoPath,
      files: Object.keys(files),
      names: new Set(['hit', 'again', 'run']),
    });
    assert.deepEqual(report.diagnostics, []);
    assert.equal(report.publishedCalls.length, calls.length);
    comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
  });
});

it('attributes calls to the assigned prototype body even without a proven receiver', async () => {
  const files = {
    'app.js': `class Sink { static hit() { return 1; } }
class Decoy { static hit() { return 2; } }
export function Desk() {}
Desk.prototype.run = function() { return Sink.hit(); };
/** @param {{prototype: {run?: () => number}}} Desk */
export function shadow(Desk) {
  Desk.prototype.run = () => Sink.hit();
}
export function nested() {
  function Desk() {}
  Desk.prototype.run = function() { return Sink.hit(); };
}
export function attach() {
  Desk.prototype.extra = () => Sink.hit();
}
/** @param {number} id */
export function Rack(id) {}
Rack.prototype.run = function() { return Sink.hit(); };
export class Other { run() { return 3; } }
Other.prototype.run = function() { return Sink.hit(); };
export function R\\u006fom() {}
R\\u006fom.prototype.run = function() { return Sink.hit(); };
export class B\\u006fx { run() { return 4; } }
Box.prototype.run = () => Sink.hit();`,
  };
  const callers = [
    'Desk.run',
    'shadow.run@6:2',
    'nested.run@10:2',
    'attach.extra@13:2',
    'Rack.run',
    'Other.run',
    'R\\u006fom.run',
    'B.u006fx.run',
  ];
  await assertCachedCalls(
    files,
    callers.map((caller) => `Method:app.js:${caller} -> Method:app.js:Sink.hit#0`),
    ({ repoPath, usedWorkerPool, graph }) => {
      const escapedOwners = Array.from(graph.iterRelationshipsByType('HAS_METHOD'))
        .filter((edge) => edge.targetId === 'Method:app.js:B.u006fx.run')
        .map((edge) => edge.sourceId);
      assert.deepEqual(escapedOwners, ['Class:app.js:B.u006fx']);
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set(['hit']),
      });
      assert.deepEqual(report.diagnostics, []);
      assert.equal(report.publishedCalls.length, callers.length);
      comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
    },
  );
});

it('projects JSDoc template constraints through nested balanced groups', async () => {
  const files = {
    'app.js': `class User { run() {} }
class T { run() {} }
/** @template {User} T
 * @param {((T))} value */
export function single(value) { value.run(); }
/** @template {User} T
 * @param {Array<((T))>} values */
export function array(values) { values[0].run(); }
/** @template {User} T
 * @param {(( ( (T) ) ))} value */
export function deep(value) { value.run(); }
/** @param {((T))} value */
export function unbound(value) { value.run(); }`,
  };
  await assertCachedCalls(
    files,
    [
      ...['single', 'array', 'deep'].map(
        (name) => 'Function:app.js:' + name + ' -> Method:app.js:User.run#0',
      ),
      'Function:app.js:unbound -> Method:app.js:T.run#0',
    ],
    ({ repoPath, usedWorkerPool, graph }) => {
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set(['run']),
      });
      assert.deepEqual(report.diagnostics, []);
      comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
    },
  );
});

it('stops a JSDoc template constraint before braces in the description', async () => {
  const files = {
    'app.js': `class T { save() {} }
class Blue { save() {} }
class follows { save() {} }
/** @template {Blue} T description {example} follows
 * @param {T} value
 * @param {follows} other */
export function described(value, other) { value.save(); other.save(); }
/** @template {Blue} T see {@link Blue} after
 * @param {T[]} values */
export function linked(values) { values[0].save(); }
/** @template {Blue} T
 * Example {additional} words
 * @param {T} value */
export function multiline(value) { value.save(); }
/** @param {T} value */
export function ordinary(value) { value.save(); }
/** @template {{ label: '}' }} T description {example} follows
 * @param {T} value */
export function structural(value) { value.save(); }
/** @template {Blue} [T=Blue] example {other} follows
 * @param {T} value */
export function optional(value) { value.save(); }`,
  };
  await assertCachedCalls(
    files,
    [
      'Function:app.js:described -> Method:app.js:Blue.save#0',
      'Function:app.js:described -> Method:app.js:follows.save#0',
      'Function:app.js:linked -> Method:app.js:Blue.save#0',
      'Function:app.js:multiline -> Method:app.js:Blue.save#0',
      'Function:app.js:ordinary -> Method:app.js:T.save#0',
      'Function:app.js:optional -> Method:app.js:Blue.save#0',
    ],
    ({ repoPath, usedWorkerPool, graph }) => {
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set(['save']),
      });
      assert.deepEqual(report.diagnostics, ['app.js:19:42 TS2339']);
      comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
    },
  );
});

it('resolves JSDoc template constraints where they are declared on cold and cached calls', async () => {
  const files = {
    'models.js': `export class Blue { save() {} }
export class Red { save() {} }`,
    'app.js': `import { Blue, Red } from './models.js';
class T { save() {} }
/** @template {Blue} T
 * @param {T} value
 * @param {T[]} items */
export function direct(value, items) {
  class Blue { save() {} }
  value.save();
  items[0].save();
}
/** @template {Red} T
 * @param {ReadonlyArray<T>} items */
export const nested = (items) => {
  class Red { save() {} }
  items[0].save();
};
/** @param {T} value */
export function ordinary(value) { value.save(); }
/** @template {Blue} U, T
 * @param {U} value
 * @param {T} unknown */
export function first(value, unknown) { value.save(); unknown.save(); }
/** @template T
 * @param {T} value */
export function opaque(value) { value.save(); }
/** @template {Blue} T
 * @param {T[]|null} values */
export function nullable(values) { values?.[0].save(); }
/** @template {Red} T
 * @param {(T|undefined)} x */
export function maybe(x) { x?.save(); }
/** @template {Blue} T
 * @param {Array<T>} items */
export function array(items) {
  class Array { save() {} }
  items[0].save(); items.save();
}
/** @template {Blue} T
 * @param {T[][]} grid
 * @param {Array<T[]>} rows */
export function deep(grid, rows) {
  grid[0][0].save(); rows[0][0].save();
  grid[0].save(); rows.save();
}`,
    'list.js': `class T { save() {} }
class Blue { save() {} }
/** @template X */
class Array { save() {} get 0() { return 0; } }
/** @template Y */
class ReadonlyArray { save() {} get 0() { return 0; } }
/** @template {Blue} T
 * @param {T[]} sugar
 * @param {Array<T>} a
 * @param {ReadonlyArray<T>} b */
export function custom(sugar, a, b) {
  a.save(); b.save(); sugar[0].save();
  a[0].save(); b[0].save(); sugar.save();
}`,
  };
  await assertCachedCalls(
    files,
    [
      'Function:app.js:direct -> Method:models.js:Blue.save#0',
      'Function:app.js:direct -> Method:models.js:Blue.save#0',
      'Function:app.js:nested -> Method:models.js:Red.save#0',
      'Function:app.js:ordinary -> Method:app.js:T.save#0',
      'Function:app.js:first -> Method:models.js:Blue.save#0',
      'Function:app.js:nullable -> Method:models.js:Blue.save#0',
      'Function:app.js:maybe -> Method:models.js:Red.save#0',
      'Function:app.js:array -> Method:models.js:Blue.save#0',
      'Function:app.js:deep -> Method:models.js:Blue.save#0',
      'Function:app.js:deep -> Method:models.js:Blue.save#0',
      'Function:list.js:custom -> Method:list.js:Array.save#0',
      'Function:list.js:custom -> Method:list.js:ReadonlyArray.save#0',
      'Function:list.js:custom -> Method:list.js:Blue.save#0',
    ],
    ({ repoPath, usedWorkerPool, graph }) => {
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set(['save']),
      });
      assert.deepEqual(report.diagnostics, [
        'app.js:22:62 TS2339',
        'app.js:25:38 TS2339',
        'app.js:36:25 TS2339',
        'app.js:43:10 TS2339',
        'app.js:43:23 TS2339',
        'list.js:13:7 TS2339',
        'list.js:13:20 TS2339',
        'list.js:13:34 TS2339',
      ]);
      comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
    },
  );
});

it('resolves nullable template elements one array dimension at a time', async () => {
  const files = {
    'models.js': `export class Blue { save() {} get 0() { return 0 } }
export class Red { save() {} }
export class Other { other() {} }`,
    'app.js': `import { Blue, Red, Other } from './models.js';
class T { save() {} }
class U { save() {} }
/** @template {Blue} T
 * @param {Array<T|null>} items */
export function basic(items) { items[0]?.save(); }
/** @template {Red} T
 * @param {ReadonlyArray<undefined | T>} items */
export function readonly(items) { class Red { save() {} } items[0]?.save(); }
/** @template {Blue} T
 * @param {(T | null)[]} items */
export function sugar(items) { items[0]?.save(); }
/** @template {Blue} T
 * @param {Array<ReadonlyArray<T|null>>} items */
export function nested(items) { items[0][0]?.save(); }
/** @template {Red} T
 * @param {ReadonlyArray<(T|undefined)[]|null>} rows */
export function mixed(rows) { rows[0]?.[0]?.save(); }
/** @template {Blue} T
 * @param {Array<T|Other|null>} items */
export function ambiguous(items) { items[0]?.save(); }
/** @template {Blue} T, U
 * @param {Array<U|null>} items */
export function unconstrained(items) { items[0]?.save(); }
/** @template {Red} n
 * @param {Array<n|null>} items */
export function shortName(items) { items[0]?.save(); }
/** @template {Blue} T
 * @param {Array<(T|null)>} items */
export function grouped(items) { const [item]=items; item?.save(); }
/** @template {Blue} T
 * @param {Array<T|null[]>} items */
export function wrongDepth(items) { items[0][0]?.save(); }
/** @template {Blue} T
 * @param {T|undefined[]} items */
export function wrongSugar(items) { items[0]?.save(); }
/** @template {Blue} T
 * @param {Array<T[]|null>} items */
export function deeper(items) { items[0]?.[0].save(); }
/** @template {Blue} T
 * @param {Array<(T)|null>} rows */
export function wrappedParameter(rows) { rows[0]?.save(); }
/** @template {Blue} T
 * @param {Array<((T|null))>} rows */
export function doubleGroup(rows) { rows[0]?.save(); }
/** @template {Blue} T
 * @param {Array<ReadonlyArray<?T>>} rows */
export function maybeLeaf(rows) { class Blue { save() {} } rows[0][0]?.save(); }
/** @template {Red} T
 * @param {(!T)[]} rows */
export function requiredLeaf(rows) { rows[0].save(); }
/** @template {Blue} T
 * @param {Array<?T|undefined>} rows */
export function mixedLeaf(rows) { rows[0]?.save(); }
/** @template {Blue} T
 * @param {Array<?T|Other>} rows */
export function mixedOwner(rows) { rows[0]?.save(); }
/** @template {Blue} T
 * @param {Array<?T>} rows */
export function unsafeLeaf(rows) { rows[0].save(); rows[0][0].save(); }`,
    'custom.js': `class Blue { save() {} }
class T { save() {} }
/** @template Y */
class ReadonlyArray { save() {} get 0() { return 0; } }
/** @template {Blue} T
 * @param {Array<ReadonlyArray<T|null>>} rows
 * @param {ReadonlyArray<T|null>[]} sugar
 * @param {ReadonlyArray<Array<T|null>>} outer */
export function read(rows, sugar, outer) {
  rows[0].save(); rows[0][0]?.save();
  sugar[0].save(); sugar[0][0]?.save();
  outer.save(); outer[0]?.save();
}`,
  };
  await assertCachedCalls(
    files,
    [
      ...[
        'basic',
        'sugar',
        'nested',
        'grouped',
        'deeper',
        'wrappedParameter',
        'doubleGroup',
        'maybeLeaf',
        'mixedLeaf',
        'unsafeLeaf',
      ].map((name) => 'Function:app.js:' + name + ' -> Method:models.js:Blue.save#0'),
      'Function:custom.js:read -> Method:custom.js:ReadonlyArray.save#0',
      'Function:custom.js:read -> Method:custom.js:ReadonlyArray.save#0',
      'Function:custom.js:read -> Method:custom.js:ReadonlyArray.save#0',
      ...['readonly', 'mixed', 'shortName', 'requiredLeaf'].map(
        (name) => 'Function:app.js:' + name + ' -> Method:models.js:Red.save#0',
      ),
    ],
    ({ repoPath, usedWorkerPool, graph }) => {
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set(['save']),
      });
      assert.deepEqual(report.diagnostics, [
        'app.js:21:45 TS2339',
        'app.js:24:49 TS2339',
        'app.js:33:49 TS2339',
        'app.js:36:46 TS2339',
        'app.js:57:44 TS2339',
        // checkJs still selects Blue.save on the first unsafe access. The extra index reads a number.
        'app.js:60:35 TS2531',
        'app.js:60:51 TS2531',
        'app.js:60:62 TS2339',
        'custom.js:10:30 TS2339',
        'custom.js:11:32 TS2339',
        'custom.js:12:26 TS2339',
      ]);
      comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
    },
  );
});

it('binds forwarded JSDoc typedefs at the declaring scope as type-only imports', async () => {
  const list = `/** @template V */
export class List { save() {} get 0() { return 0; } static save() {} }`;
  const files = {
    'model.js': list,
    'next.js': list,
    'main.js': `class Blue { save() {} }
class List { save() {} }
class T { save() {} }
/** @template X @typedef {import('./model.js').List<X>} ReadonlyArray */
/** @template {Blue} T
 * @param {ReadonlyArray<T|null>} rows
 * @param {Array<ReadonlyArray<?T>>} nested */
export function read(rows, nested) {
  class ReadonlyArray { save() {} }
  rows.save(); nested[0].save(); rows[0].save();
}
/** @param {ReadonlyArray<Blue>} value
 * @returns {import('./model.js').List<Blue>} */
export function matching(value) { return value; }
/** @param {Array<Blue>} value
 * @returns {import('./model.js').List<Blue>} */
export function other(value) { return value; }
export function outer() {
  /** @template X
   * @typedef {import('./next.js').List<X>} ReadonlyArray */
  /** @template {Blue} T
   * @param {ReadonlyArray<T>} rows */
  function inside(rows) { rows.save(); }
}`,
    'plain.js': `class Blue { save() {} }
export function outer() {
  /** @template X @typedef {import('./model.js').List<X>} ReadonlyArray */
  /** @template {Blue} T
   * @param {ReadonlyArray<T>} rows */
  function inside(rows) { rows.save(); }
}
/** @template {Blue} T
 * @param {ReadonlyArray<T>} rows */
export function read(rows) { rows[0].save(); }`,
    'value.js': `class Blue { save() {} }
/** @template X @typedef {import('./model.js').List<X>} ReadonlyArray */
const ReadonlyArray = { save() {} };
/** @template {Blue} T
 * @param {ReadonlyArray<T>} rows */
export function read(rows) { rows.save(); ReadonlyArray.save(); }`,
    'direct.js': `class Blue { save() {} }
/** @template X @typedef {import('./model.js').List<X>} Array */
/** @template {Blue} T
 * @param {Array<T>} rows */
export function read(rows) {
  rows.save(); rows[0].save(); Array.save();
}`,
  };
  await assertCachedCalls(
    files,
    [
      'Function:direct.js:read -> Method:model.js:List.save#0@2:20',
      'Function:main.js:read -> Method:model.js:List.save#0@2:20',
      'Function:main.js:read -> Method:model.js:List.save#0@2:20',
      'Function:main.js:outer.inside@22:2 -> Method:next.js:List.save#0@2:20',
      'Function:plain.js:outer.inside@5:2 -> Method:model.js:List.save#0@2:20',
      'Function:plain.js:read -> Method:plain.js:Blue.save#0',
      'Function:value.js:read -> Method:model.js:List.save#0@2:20',
      'Function:value.js:read -> Method:value.js:ReadonlyArray.save#0',
    ],
    ({ repoPath, graph, usedWorkerPool }) => {
      const imports = Array.from(graph.iterRelationshipsByType('IMPORTS'));
      assert.equal(imports.length, 5);
      assert.deepEqual(
        new Set(
          imports.map(({ sourceId, targetId, reason }) => {
            assert.equal(reason, 'javascript-scope: import (type-only)');
            return sourceId + ' -> ' + targetId;
          }),
        ),
        new Set([
          'File:direct.js -> File:model.js',
          'File:main.js -> File:model.js',
          'File:main.js -> File:next.js',
          'File:plain.js -> File:model.js',
          'File:value.js -> File:model.js',
        ]),
      );
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set(['save']),
      });
      assert.deepEqual(report.diagnostics, [
        'direct.js:6:23 TS2339',
        'direct.js:6:37 TS2339',
        'main.js:10:41 TS2339',
        // Only the imported alias is assignable to List. A built-in array lacks save.
        'main.js:17:31 TS2739',
      ]);
      comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
    },
  );
});

it('retains the forwarded JSDoc container across scoped paths and closing lines', async () => {
  const list = `/** @template V */
export class List { save() {} }`;
  const read = (source: string, close: string) => `class Blue { save() {} }
/** @template X
 * @typedef {import('${source}').List<X>} ReadonlyArray${close}*/
/** @param {ReadonlyArray<Blue>} rows */
export function read(rows) { rows.save(); }`;
  const files = {
    '@scope/model.js': list,
    'model.js': list,
    'inline.js': read('./@scope/model.js', ' '),
    'separate.js': read('./model.js', '\n '),
    'both.js': read('./@scope/model.js', '\r\n '),
    'ordinary.js': read('./model.js', ' '),
  };
  await assertCachedCalls(
    files,
    [
      'Function:both.js:read -> Method:@scope/model.js:List.save#0',
      'Function:inline.js:read -> Method:@scope/model.js:List.save#0',
      'Function:ordinary.js:read -> Method:model.js:List.save#0',
      'Function:separate.js:read -> Method:model.js:List.save#0',
    ],
    ({ repoPath, graph }) => {
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set(['save']),
      });
      assert.deepEqual(report.diagnostics, []);
      assert.equal(report.publishedCalls.length, 4);
      comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
      const imports = Array.from(graph.iterRelationshipsByType('IMPORTS'));
      assert.equal(imports.length, 4);
      for (const edge of imports) assert.equal(edge.reason, 'javascript-scope: import (type-only)');
    },
  );
});

it('declines missing or conflicting JSDoc typedef owners', async () => {
  const declaration = `/** @template X @typedef {import('./model.js').List<X>} ReadonlyArray */`;
  const read = `class Blue { save() {} }
class List { save() {} }
/** @template {Blue} T
 * @param {ReadonlyArray<T>} rows */
export function read(rows) { rows.save(); }`;
  await assertCachedCalls(
    {
      'model.js': `/** @template V */
export class List { save() {} }`,
      'duplicate.js': [declaration, declaration, read].join('\n'),
      'class.js': [declaration, 'class ReadonlyArray { save() {} }', read].join('\n'),
      'missing.js': [
        "/** @template V @typedef {import('./missing-target.js').List<V>} ReadonlyArray */",
        read,
      ].join('\n'),
    },
    [],
    ({ graph }) => {
      assert.deepEqual(Array.from(graph.iterRelationshipsByType('IMPORTS')), []);
    },
  );
});

it('projects destructured JSDoc array slots in their template declaration scope', async () => {
  const files = {
    'models.js': `export class Blue { save() {} }
export class Red { save() {} }`,
    'app.js': `import { Blue, Red } from './models.js';
class T { save() {} }
/** @template {Blue} T
 * @param {T[]} xs
 * @param {Array<ReadonlyArray<T>>} rows */
export function pick(xs, rows) {
  class Blue { save() {} }
  const [item, ...tail] = xs;
  const [[nested]] = rows;
  item.save();
  tail[0].save();
  nested.save();
  tail.save();
}
/** @template {Red} T
 * @param {T[][]} grid
 * @param {ReadonlyArray<T>} xs */
export function unwrap(grid, xs) {
  const [row] = grid;
  const [cell] = row;
  const [, second] = xs;
  cell.save();
  second.save();
  row.save();
}
/** @template T
 * @param {Array<Array<T>>} rows
 * @param {T[]} xs */
export function opaque(rows, xs) {
  const [[nested]] = rows;
  const [item] = xs;
  nested.save();
  item.save();
}
/** @param {T[]} xs */
export function plain(xs) { const [item] = xs; item.save() }`,
  };
  await assertCachedCalls(
    files,
    [
      'Function:app.js:pick -> Method:models.js:Blue.save#0',
      'Function:app.js:pick -> Method:models.js:Blue.save#0',
      'Function:app.js:pick -> Method:models.js:Blue.save#0',
      'Function:app.js:unwrap -> Method:models.js:Red.save#0',
      'Function:app.js:unwrap -> Method:models.js:Red.save#0',
      'Function:app.js:plain -> Method:app.js:T.save#0',
    ],
    ({ repoPath, usedWorkerPool, graph }) => {
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set(['save']),
      });
      assert.deepEqual(report.diagnostics, [
        'app.js:13:7 TS2339',
        'app.js:24:6 TS2339',
        'app.js:32:9 TS2339',
        'app.js:33:7 TS2339',
      ]);
      comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
    },
  );
});

it('distinguishes a shadowed array element from a callable container in JSDoc', async () => {
  const files = {
    'app.js': `export class T { save() {} }
class Item { save() {} }
/** @template T
 * @param {T[]} xs
 * @param {ReadonlyArray<T>} ys */
export function opaque(xs, ys) {
  xs.save();
  ys.save();
  xs[0].save();
}
/** @template {Item} T @param {T[]} xs */
export function bound(xs) { xs[0].save(); xs.save(); }
/** @param {Item[]} xs */
export function ordinary(xs) { xs[0].save(); xs.save(); }
/** @param {T} item */
export function concrete(item) { item.save() }
/** @template T @param {T} current */
export function outer(current) {
  /** @param {T[]} xs @param {Array<T>} ys */
  function inner(xs, ys) { xs.save(); ys.save(); }
}
/** @template {Item} T @param {T} current */
export function owner(current) {
  current.save();
  /** @param {ReadonlyArray<T>} xs */
  function inner(xs) { xs.save(); }
}`,
    'custom.js': `class T { save() {} }
/** @template V */
class Array { save() {} get 0() { return 1; } }
/** @template T @param {Array<T>} xs */
export function local(xs) { xs.save(); xs[0].save(); }`,
  };
  await assertCachedCalls(
    files,
    [
      'Function:app.js:bound -> Method:app.js:Item.save#0',
      'Function:app.js:ordinary -> Method:app.js:Item.save#0',
      'Function:app.js:concrete -> Method:app.js:T.save#0',
      'Function:app.js:owner -> Method:app.js:Item.save#0',
      'Function:custom.js:local -> Method:custom.js:Array.save#0',
    ],
    ({ repoPath, usedWorkerPool, graph }) => {
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set(['save']),
      });
      assert.deepEqual(report.diagnostics, [
        'app.js:7:5 TS2339',
        'app.js:8:5 TS2339',
        'app.js:9:8 TS2339',
        'app.js:12:45 TS2339',
        'app.js:14:48 TS2339',
        'app.js:20:30 TS2339',
        'app.js:20:41 TS2339',
        'app.js:26:26 TS2339',
        'custom.js:5:45 TS2339',
      ]);
      comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
    },
  );
});

for (const file of ['dynamic.js', 'dynamic.ts']) {
  const fn = (name: string) => 'Function:' + file + ':' + name;
  const calls = (from: string, to: string) => fn(from) + ' -> ' + fn(to);

  it(
    'keeps arguments and key evaluation without guessing a dynamic callee in ' + file,
    async () => {
      await assertCachedCalls(
        {
          [file]: `function real() {}
function decoy() {}
function trace() {}
function pick() { return "run"; }
export const registry = { run: decoy };
export function byKey(obj) { obj[pick()](trace()); }
export function byReflection(obj,key) { Reflect.get(obj,key)(trace()); }
export function computedAlias(obj,key) { const fn = obj[key]; fn(trace()); }
export function directAlias() { const fn = real; fn(); }
export function registryCall() { registry.run(); }
export function callback() { return function () { this.run(); }; }
export function evaluated(code) { eval(code).run(trace()); }
export function reflected(obj,key) { Reflect.get(obj,key).run(trace()); }
export function proxied(obj,handler) { const p = new Proxy(obj,handler); p.run(trace()); p.run(); }
export function inline(obj,handler) { new Proxy(obj,handler).run(trace()); new Proxy(obj,handler).run(); }
const known = { hook: real, invoke() { this.hook(); } };
function factory() { return known; }
export function fromFactory() { factory().hook(); }
class Keys {
  run() {}
  [Symbol.iterator]() {}
  '[Symbol.iterator]'() {}
}
export function symbols(key) {
  const value = new Keys();
  value[Symbol.iterator]();
  value['[Symbol.iterator]']();
  value[Symbol('run')]();
  value[key]();
}
export function shadowed() {
  class Proxy { run() {} }
  const local = new Proxy();
  local.run();
}
export function indirect(obj,key,code) {
  const evaluated = eval(code);
  const reflected = Reflect.get(obj,key);
  evaluated.run(trace());
  reflected.run(trace());
}
export function inBlock() {
  {
    class Date { getTime() {} }
    const p = new Date();
    p.getTime();
  }
  return () => new Date().getTime();
}
export function wrapped() {
  const api = Object.freeze({ ready: real });
  api.ready();
}
export function inlineWrapper() {
  Object.freeze({ done: real }).done();
}`,
        },
        [
          calls('byKey', 'pick'),
          calls('byKey', 'trace'),
          calls('byReflection', 'trace'),
          calls('computedAlias', 'trace'),
          calls('directAlias', 'real'),
          calls('registryCall', 'decoy'),
          // The graph also publishes the callable property declaration.
          fn('registryCall') + ' -> Property:' + file + ':registry.run',
          calls('evaluated', 'trace'),
          calls('reflected', 'trace'),
          calls('proxied', 'trace'),
          calls('inline', 'trace'),
          'Method:' + file + ':known.invoke#0 -> ' + fn('real'),
          calls('fromFactory', 'factory'),
          calls('fromFactory', 'real'),
          fn('symbols') + ' -> Class:' + file + ':Keys',
          fn('symbols') + ' -> Method:' + file + ':Keys.[Symbol.iterator]#0',
          fn('symbols') + ' -> Method:' + file + ':Keys.["[Symbol.iterator]"]#0',
          fn('shadowed') + ' -> Class:' + file + ':Proxy',
          fn('shadowed') + ' -> Method:' + file + ':Proxy.run#0',
          calls('indirect', 'trace'),
          fn('inBlock') + ' -> Class:' + file + ':Date',
          fn('inBlock') + ' -> Method:' + file + ':Date.getTime#0',
          calls('wrapped', 'real'),
          calls('inlineWrapper', 'real'),
        ],
      );
    },
  );

  it('keeps calls in arguments to built-ins and honors a local shadow in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `function values() { return [1, 2]; }
function separator() { return ', '; }
function key() { return 1; }
function text() { return '1'; }
export function sequence() {
  return Iterator.concat(values()).windows(1).includes(key());
}
export function together() {
  return Iterator.zip([values()]).chunks(2).join(separator());
}
export function keyed() { return Iterator.zipKeyed({ items: values() }); }
export function insert() { return new Map().getOrInsert(key(), text()); }
export function compute() { return new Map().getOrInsertComputed(key(), text); }
export function collect() { return Array.fromAsync(values(), text); }
export function clock() { Atomics.pause(); return Temporal.Now.instant(); }
export function parse() { return JSON.parse(text()); }
export function shadow() {
  class Atomics { static pause() {} }
  Atomics.pause();
}`,
        ['outside' + file.slice(-3)]: `export class Iterator {
  static concat(items) {}
  static zip(items) {}
  static zipKeyed(items) {}
  windows(size) {}
  chunks(size) {}
  join(separator) {}
  includes(item) {}
}
export class Map {
  getOrInsert(key, value) {}
  getOrInsertComputed(key, callback) {}
}
export class Array { static fromAsync(items, mapper) {} }
export class Atomics { static pause() {} }
export class Now { static instant() {} }
export class JSON { static parse(source) {} }`,
      },
      [
        calls('sequence', 'values'),
        calls('sequence', 'key'),
        calls('together', 'values'),
        calls('together', 'separator'),
        calls('keyed', 'values'),
        calls('insert', 'key'),
        calls('insert', 'text'),
        calls('compute', 'key'),
        calls('collect', 'values'),
        calls('parse', 'text'),
        fn('shadow') + ' -> Method:' + file + ':Atomics.pause#0',
      ],
    );
  });
}

it('keeps shadowed Promise applications separate for each JSDoc parameter', async () => {
  await assertCachedCalls(
    {
      'app.js': `/** @template T */
class Promise { run() {} }
/** @template T */
class PromiseLike { then(fn) {} run() {} }
class A { run() {} }
class B { run() {} }
/** @param {Promise<A>} left
 * @param {PromiseLike<B>} right */
export async function normal(left, right) {
  (await left).run();
  (await right).run();
}
/** @param {PromiseLike<B>} right
 * @param {Promise<A>} left */
export async function swapped(right, left) {
  (await left).run();
  (await right).run();
}
/** @param {PromiseLike<B>} right */
export async function opaque(right) {
  (await right).run();
}
/** @param {Promise<A>} left */
export async function identity(left) {
  (await left).run();
}`,
    },
    [
      'Function:app.js:normal -> Method:app.js:Promise.run#0',
      'Function:app.js:swapped -> Method:app.js:Promise.run#0',
      'Function:app.js:identity -> Method:app.js:Promise.run#0',
    ],
  );
});

it('preserves the declared JSDoc result across an implementation namesake', async () => {
  // The legacy models.User qualifier has no declaration (TS2503). Only
  // the direct construction of the named import supports that receiver.
  await assertCachedCalls(
    {
      'api.js': 'export class User { run() {} }',
      'impl.js': 'export class User { run() {} hidden() {} }',
      'unrelated.ts': `export namespace api { export class User { run() {} hidden() {} } }
export namespace models { export class User { run() {} } }`,
      'augment.d.ts':
        'export {}; declare global { namespace library { type User = {run(): void} } }',
      'global.d.ts': 'declare namespace contracts { interface User { run(): void; } }',
      'client.js': `const { User } = require('./impl.js');
/** @returns {Promise<contracts.User>} */
async function load() { return new User(); }
async function invalid() { const user = await load(); user.hidden(); }
async function chained() { (await load()).hidden(); }
/** @returns {Promise<library.User>} */
async function typed() { return new User(); }
async function blocked() { const user = await typed(); user.hidden(); }
/** @returns {Promise<models.User>} */
async function legacy() { return new User(); }
async function use() { const user = await legacy(); user.run(); }
async function useDirect() { (await legacy()).hidden(); }`,
      'app.js': `import * as api from './api.js';
import { User } from './impl.js';
/** @returns {Promise<api.User>} */
async function read() { return new User(); }
/** @returns {Promise<User>} */
async function concrete() { return new User(); }
export async function assigned() { const user = await read(); user.run(); }
export async function chained() { (await read()).run(); }
export async function invalid() { (await read()).hidden(); }
export async function valid() { (await concrete()).hidden(); }`,
    },
    [
      'Function:client.js:load -> Class:impl.js:User',
      'Function:client.js:invalid -> Function:client.js:load',
      'Function:client.js:chained -> Function:client.js:load',
      'Function:client.js:typed -> Class:impl.js:User',
      'Function:client.js:blocked -> Function:client.js:typed',
      'Function:client.js:legacy -> Class:impl.js:User',
      'Function:client.js:use -> Function:client.js:legacy',
      'Function:client.js:use -> Method:impl.js:User.run#0',
      'Function:client.js:useDirect -> Function:client.js:legacy',
      'Function:client.js:useDirect -> Method:impl.js:User.hidden#0',
      'Function:app.js:read -> Class:impl.js:User',
      'Function:app.js:concrete -> Class:impl.js:User',
      'Function:app.js:assigned -> Function:app.js:read',
      'Function:app.js:assigned -> Method:api.js:User.run#0',
      'Function:app.js:chained -> Function:app.js:read',
      'Function:app.js:chained -> Method:api.js:User.run#0',
      'Function:app.js:invalid -> Function:app.js:read',
      'Function:app.js:valid -> Function:app.js:concrete',
      'Function:app.js:valid -> Method:impl.js:User.hidden#0',
    ],
  );
});

it('uses the owning program or agreement for ambient JSDoc qualifiers', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-jsdoc-programs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = `import { User } from '../impl.js';
/** @returns {Promise<models.User>} */
async function load() { return new User(); }
export async function chain() { (await load()).hidden(); }
export async function assigned() { const u=await load(); u.hidden(); }`;
  const consumers = ['app/from-import.js', 'app/root.js', 'other/root.js', 'shared/root.js'];
  const config = (...extra: string[]) =>
    JSON.stringify({
      compilerOptions: {
        allowJs: true,
        checkJs: true,
        types: [],
        target: 'ES2022',
        module: 'ESNext',
        noEmit: true,
      },
      files: ['../index.ts', '../app/root.js', '../other/root.js', '../shared/root.js', ...extra],
    });
  const fixture = await createFileResultsFixture(
    root,
    {
      ...Object.fromEntries(consumers.map((file) => [file, source])),
      'index.ts': "import './app/from-import.js';",
      'impl.js': 'export class User { run() {} hidden() {} }',
      'other/global.d.ts': 'declare namespace models { interface User { run(): void } }',
      'app/tsconfig.json': config(),
      'other/tsconfig.json': config('global.d.ts'),
    },
    bundledParseWorker,
  );
  // The named constructor is the only evidence in app. The qualifier
  // names a real declaration in other, whose contract excludes hidden.
  compilerReport(
    fixture.repo,
    consumers.map((file) => file + ':2:22 TS2503'),
    false,
    {
      projects: ['app/tsconfig.json'],
    },
  );
  compilerReport(
    fixture.repo,
    consumers.flatMap((file) => [file + ':4:47 TS2339', file + ':5:59 TS2339']),
    false,
    { projects: ['other/tsconfig.json'] },
  );
  const expected = consumers.flatMap((file) => [
    'Function:' + file + ':load -> Class:impl.js:User',
    ...['assigned', 'chain'].flatMap((caller) => {
      const from = 'Function:' + file + ':' + caller + ' -> ';
      const load = from + 'Function:' + file + ':load';
      return file === 'other/root.js' ? [load] : [load, from + 'Method:impl.js:User.hidden#0'];
    }),
  ]);
  for (const pass of ['cold', 'reuse'] as const) {
    const result = await fixture.run(pass);
    if (pass === 'reuse') assert.equal(result.parseCacheHitFileCount, 7);
    const calls = Array.from(
      result.graph.iterRelationshipsByType('CALLS'),
      (edge) => edge.sourceId + ' -> ' + edge.targetId,
    );
    assert.deepEqual(calls.sort(), expected.sort());
  }
});

it('requires construction evidence for a JSDoc result with an unbound namespace', async () => {
  await assertCachedCalls(
    {
      'impl.js': 'export class User { run() {} hidden() {} }',
      'app.js': `import { User } from './impl.js';
class Other { run() {} }
/** @returns {Promise<models.User>} */
async function legacy() { return new User(); }
/** @returns {Promise<models.User>} */
async function different() { return new Other(); }
/** @returns {Promise<models.User>} */
async function missing() { return undefined; }
/** @returns {Promise<models.User>} */
async function absent() { throw new Error(); }
/** @returns {Promise<models.User>} */
async function fabricated() { return { run() {} }; }
export async function saved() { const user = await legacy(); user.run(); }
export async function direct() { (await legacy()).hidden(); }
export async function otherSaved() { const user = await different(); user.hidden(); }
export async function otherDirect() { (await different()).hidden(); }
export async function empty() { (await missing()).hidden(); }
export async function thrown() { (await absent()).hidden(); }
export async function literal() { (await fabricated()).hidden(); }
export async function savedLiteral() { const user = await fabricated(); user.hidden(); }`,
    },
    [
      'Function:app.js:legacy -> Class:impl.js:User',
      'Function:app.js:different -> Class:app.js:Other',
      'Function:app.js:saved -> Function:app.js:legacy',
      'Function:app.js:saved -> Method:impl.js:User.run#0',
      'Function:app.js:direct -> Function:app.js:legacy',
      'Function:app.js:direct -> Method:impl.js:User.hidden#0',
      'Function:app.js:otherSaved -> Function:app.js:different',
      'Function:app.js:otherDirect -> Function:app.js:different',
      'Function:app.js:empty -> Function:app.js:missing',
      'Function:app.js:thrown -> Function:app.js:absent',
      'Function:app.js:literal -> Function:app.js:fabricated',
      'Function:app.js:savedLiteral -> Function:app.js:fabricated',
    ],
  );
});

it('matches escaped CommonJS loader calls to the exact overload result', async () => {
  // Node loads the explicit path even with an identifier escape in require.
  // The untyped spread cannot select an overload result.
  await assertCachedCalls(
    {
      'types.ts': `export class Exact { run() {} }
export class Other { run() {} }
export function choose(kind: 'yes'): Exact;
export function choose(kind: string): Other;
export function choose(kind: string): Exact | Other { throw new Error(); }`,
      'app.js': String.raw`const { choose } = requ\u0069re('./types.ts');
function literal() { choose('yes').run(); }
function constant() { const key = 'yes'; choose(key).run(); }
/** @param {[string]} pair */
function tuple(pair) { choose(...pair).run(); }
function unknown(args) { choose(...args).run(); }`,
    },
    [
      'Function:app.js:literal -> Function:types.ts:choose',
      'Function:app.js:literal -> Method:types.ts:Exact.run#0',
      'Function:app.js:constant -> Function:types.ts:choose',
      'Function:app.js:constant -> Method:types.ts:Exact.run#0',
      'Function:app.js:tuple -> Function:types.ts:choose',
      'Function:app.js:tuple -> Method:types.ts:Other.run#0',
      'Function:app.js:unknown -> Function:types.ts:choose',
    ],
  );
});

it('preserves a more specific JSDoc receiver on guarded calls and their results', async () => {
  await assertCachedCalls(
    {
      'app.js': `export class Root { run() {} }
export class Branch extends Root { run() {} extra=0; }
export class Base {
  /** @returns {Root} */
  check() { return new Root(); }
}
export class Child extends Base {
  /** @returns {Branch} */
  check() { return new Branch(); }
}
export class AsyncBase {
  /** @returns {Promise<Root>} */
  async check() { return new Root(); }
}
export class AsyncChild extends AsyncBase {
  /** @returns {Promise<Branch>} */
  async check() { return new Branch(); }
}
/** @param {Base} x */
export function down(x) {if(x instanceof Child) x.check().run();}
/** @param {Child} x */
export function parent(x) {if(x instanceof Base) x.check().run();}
/** @param {Child} x */
export function save(x) {if(x instanceof Base) {const y=x.check();y.run();}}
/** @param {Base} x */
export function saved(x) {if(x instanceof Child) {const y=x.check();y.run();}}
/** @param {AsyncChild} x */
export async function typed(x) {if(x instanceof AsyncBase) {const y=await x.check();y.run();}}
/** @param {AsyncBase} x */
export async function narrow(x) {if(x instanceof AsyncChild) {const y=await x.check();y.run();}}
/** @param {Child|undefined} x */
export function nullable(x) { if(x instanceof Base) { const y=x.check(); y.run(); } }
/** @param {AsyncChild|undefined} x */
export async function possible(x) { if(x instanceof AsyncBase) { const y=await x.check(); y.run(); } }
/** @param {Child} x */
export function alias(x) { const y=x; if(y instanceof Base) {const a=y.check();a.run();} }
/** @param {Child} x */
export function shadow(x) { if(x instanceof Base) { const x=new Base(); const y=x.check(); y.run(); } }
/** @param {Base} x */
export function reset(x) { if(x instanceof Child) { x=new Base(); const y=x.check(); y.run(); } }`,
    },
    [
      'Method:app.js:Base.check#0 -> Class:app.js:Root',
      'Method:app.js:Child.check#0 -> Class:app.js:Branch',
      'Method:app.js:AsyncBase.check#0 -> Class:app.js:Root',
      'Method:app.js:AsyncChild.check#0 -> Class:app.js:Branch',
      ...['down', 'parent', 'save', 'saved', 'nullable', 'alias'].map(
        (name) => `Function:app.js:${name} -> Method:app.js:Child.check#0`,
      ),
      ...[
        'down',
        'parent',
        'save',
        'saved',
        'typed',
        'narrow',
        'nullable',
        'possible',
        'alias',
      ].map((name) => `Function:app.js:${name} -> Method:app.js:Branch.run#0`),
      ...['typed', 'narrow', 'possible'].map(
        (name) => `Function:app.js:${name} -> Method:app.js:AsyncChild.check#0`,
      ),
      'Function:app.js:shadow -> Method:app.js:Base.check#0',
      'Function:app.js:reset -> Method:app.js:Base.check#0',
      'Function:app.js:shadow -> Method:app.js:Root.run#0',
      'Function:app.js:reset -> Method:app.js:Root.run#0',
      'Function:app.js:shadow -> Class:app.js:Base',
      'Function:app.js:reset -> Class:app.js:Base',
    ],
  );
});

it('uses ordered instanceof checks for JSDoc receivers across modules', async () => {
  await assertCachedCalls(
    {
      'values.js': `export class Root { run() {} }
export class Branch extends Root { run() {} extra=0; }
export class OtherRun { run() {} own='' }`,
      'actual.js': `import { Root, Branch, OtherRun } from './values.js';
export class Base {
  /** @returns {Root} */
  check() { return new Root(); }
}
export class Child extends Base {
  /** @returns {Branch} */
  check() { return new Branch(); }
}
export class AsyncBase {
  /** @returns {Promise<Root>} */
  async check() { return new Root(); }
}
export class AsyncChild extends AsyncBase {
  /** @returns {Promise<Branch>} */
  async check() { return new Branch(); }
}
export class Other {
  /** @returns {OtherRun} */
  check() { return new OtherRun(); }
  label='';
}
export class Job {
  /** @returns {Promise<OtherRun>} */
  async check() { return new OtherRun(); }
}
export class Built { check() { return new Branch(); } }
export class Another { check() { return new OtherRun(); } }
export class Wide {
  ${Array.from({ length: 36 }, (_, i) => 'field' + i + '=0;').join(' ')}
  /** @returns {Branch} */
  check() { return new Branch(); }
}`,
      'app.js': `import { Child, Base, Other, AsyncBase, AsyncChild, Job, Built, Another, Wide } from './actual.js';
class Decoy { check() {} run() {} }
/** @param {Base} x */
export function forward(x) { if(x instanceof Child && x instanceof Base) x.check().run(); }
/** @param {Base} x */
export function reverse(x) { if(x instanceof Base && x instanceof Child) {const y=x.check();y.run();} }
/** @param {Base} x */
export function nested(x) { if(x instanceof Child) { if(x instanceof Base) x.check().run(); } }
/** @param {AsyncBase} x */
export async function both(x) { if(x instanceof AsyncChild && x instanceof AsyncBase) { const y=await x.check();y.run(); } }
/** @param {Base} x */
export function mutable(x) { if(x instanceof Child && x instanceof Base) { x=new Base();x.check().run(); } }
/** @param {Base} x */
export function inner(x) { if(x instanceof Child && x instanceof Base) { const x=new Base();x.check().run(); } }
/** @param {Base} x */
export function outside(x) { if(x instanceof Child && x instanceof Base) {} x.check().run(); }
/** @param {Child} x */
export function unrelated(x) { if(x instanceof Other && x) x.check().run(); }
/** @param {AsyncChild} x */
export async function asyncOther(x) { if(x instanceof Job && x) { const y=await x.check(); y.run(); } }
/** @param {Built} x */
export function inferred(x) { if(x instanceof Another && x) x.check().run(); }
/** @param {Another} x */
export function reversed(x) { if(x && x instanceof Built) x.check().run(); }
/** @param {Base} x */
export function wide(x) { if (x instanceof Wide) x.check().run(); }
/** @param {Other} x */
export function wideConflict(x) { if (x instanceof Wide && x) x.check().run(); }
/** @param {Wide} x */
export function widePrior(x) { if (x instanceof Other) x.check().run(); }
/** @param {Base} x */
export function copied(x) { if (x instanceof Child && x instanceof Base) { const a=x; const copy=a; x=new Base(); copy.check().run(); } }
/** @param {Base} x */
export function restored(x) { if (x instanceof Child && x instanceof Base) { x=new Base(); const copy=x; copy.check().run(); } }
/** @param {Base} x */
export function annotated(x) { if (x instanceof Child && x instanceof Base) {
  /** @type {Base} */
  const copy=x; copy.check().run(); } }
/** @param {Base} x */
export function captured(x) { if (x instanceof Child) { const copy=x; return () => copy.check().run(); } }`,
    },
    [
      'Method:actual.js:Base.check#0 -> Class:values.js:Root',
      'Method:actual.js:Child.check#0 -> Class:values.js:Branch',
      'Method:actual.js:AsyncBase.check#0 -> Class:values.js:Root',
      'Method:actual.js:AsyncChild.check#0 -> Class:values.js:Branch',
      'Method:actual.js:Other.check#0 -> Class:values.js:OtherRun',
      'Method:actual.js:Job.check#0 -> Class:values.js:OtherRun',
      'Method:actual.js:Built.check#0 -> Class:values.js:Branch',
      'Method:actual.js:Another.check#0 -> Class:values.js:OtherRun',
      'Method:actual.js:Wide.check#0 -> Class:values.js:Branch',
      'Function:app.js:captured.fn@39:77 -> Method:actual.js:Child.check#0',
      'Function:app.js:captured.fn@39:77 -> Method:values.js:Branch.run#0',
      ...['forward', 'reverse', 'nested', 'unrelated', 'copied'].map(
        (name) => `Function:app.js:${name} -> Method:actual.js:Child.check#0`,
      ),
      ...['mutable', 'inner', 'outside', 'restored', 'annotated'].map(
        (name) => `Function:app.js:${name} -> Method:actual.js:Base.check#0`,
      ),
      'Function:app.js:both -> Method:actual.js:AsyncChild.check#0',
      'Function:app.js:asyncOther -> Method:actual.js:AsyncChild.check#0',
      ...[
        'forward',
        'reverse',
        'nested',
        'unrelated',
        'both',
        'asyncOther',
        'inferred',
        'wide',
        'widePrior',
        'copied',
      ].map((name) => `Function:app.js:${name} -> Method:values.js:Branch.run#0`),
      ...['mutable', 'inner', 'outside', 'restored', 'annotated'].map(
        (name) => `Function:app.js:${name} -> Method:values.js:Root.run#0`,
      ),
      ...['mutable', 'inner', 'copied', 'restored'].map(
        (name) => `Function:app.js:${name} -> Class:actual.js:Base`,
      ),
      'Function:app.js:inferred -> Method:actual.js:Built.check#0',
      'Function:app.js:reversed -> Method:actual.js:Another.check#0',
      'Function:app.js:reversed -> Method:values.js:OtherRun.run#0',
      'Function:app.js:wideConflict -> Method:values.js:OtherRun.run#0',
      'Function:app.js:wide -> Method:actual.js:Wide.check#0',
      'Function:app.js:widePrior -> Method:actual.js:Wide.check#0',
      'Function:app.js:wideConflict -> Method:actual.js:Other.check#0',
    ],
  );
});

it('never substitutes a competing JSDoc method on incomplete result evidence', async () => {
  // Factory calls and Promise.resolve do not supply return signatures here.
  // Keep opaque and wrapped unresolved until the provider can compare them.
  await assertCachedCalls(
    {
      'values.js': `export class A { run() {} left = 1; }
export class B { run() {} right = ''; }`,
      'app.js': `import { A, B } from './values.js';
class LocalA { check() { const value = new A(); return value; } }
class LocalB { check() { const value = new B(); return value; } }
class TaskA { async check() { return new A(); } }
class TaskB { async check() { return new B(); } }
function makeA() { return new A(); }
function makeB() { return new B(); }
class IndirectA { check() { return makeA(); } }
class IndirectB { check() { return makeB(); } }
class WrappedA { check() { return Promise.resolve(new A()); } }
class WrappedB { check() { return Promise.resolve(new B()); } }
/** @param {LocalA} x */
export function local(x) { if (x instanceof LocalB && x) x.check().run(); }
/** @param {TaskB} x */
export function task(x) { if (x instanceof TaskA && x) x.check(); }
/** @param {IndirectA} x */
export function opaque(x) { if (x instanceof IndirectB && x) x.check(); }
/** @param {WrappedA} x */
export function wrapped(x) { if (x instanceof WrappedB && x) x.check(); }
class Defaulted { check(flag=true) { return 1; } }
class Textual { check() { return 'x'; } }
/** @param {Defaulted} x */
export function defaulted(x) { if (x instanceof Textual && x) x.check(); }`,
    },
    [
      'Method:app.js:LocalA.check#0 -> Class:values.js:A',
      'Method:app.js:LocalB.check#0 -> Class:values.js:B',
      'Method:app.js:TaskA.check#0 -> Class:values.js:A',
      'Method:app.js:TaskB.check#0 -> Class:values.js:B',
      'Method:app.js:IndirectA.check#0 -> Function:app.js:makeA',
      'Method:app.js:WrappedA.check#0 -> Class:values.js:A',
      'Method:app.js:IndirectB.check#0 -> Function:app.js:makeB',
      'Method:app.js:WrappedB.check#0 -> Class:values.js:B',
      'Function:app.js:makeA -> Class:values.js:A',
      'Function:app.js:makeB -> Class:values.js:B',
      'Function:app.js:local -> Method:app.js:LocalA.check#0',
      'Function:app.js:local -> Method:values.js:A.run#0',
      'Function:app.js:task -> Method:app.js:TaskB.check#0',
      'Function:app.js:defaulted -> Method:app.js:Defaulted.check#1',
    ],
  );
});

it('resolves generic array owners and keeps invalid JSDoc applications opaque', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-jsdoc-arrays-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const read = `class Entry { save() {} }
/** @param {Array<Entry>} xs */
export function read(xs) { xs.save(); xs[0].save(); }
/** @template {Entry} T @param {Array<T>} xs */
export function bound(xs) { xs.save(); xs[0].save(); }`;
  const declaration = 'class Array { save() {} get 0() { return 1; } }';
  const files = {
    'generic.js': ['/** @template V */', declaration, read].join('\n'),
    'invalid.js': [declaration, read].join('\n'),
  };
  const fixture = await createFileResultsFixture(
    root,
    {
      ...files,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          allowJs: true,
          checkJs: true,
          strict: true,
          types: [],
          target: 'ES2022',
          module: 'ESNext',
          noEmit: true,
        },
      }),
    },
    bundledParseWorker,
  );
  const report = compilerReport(fixture.repo, [
    'generic.js:5:44 TS2339',
    'generic.js:7:45 TS2339',
    'invalid.js:3:12 TS2315',
    'invalid.js:5:32 TS2315',
  ]);
  assert.equal(report.publishedCalls.length, 2);
  assert.equal(report.CALLS.sites.length, 2);
  const expected = report.CALLS.sites.map((site, i) => ({
    ...site,
    caller: report.publishedCalls[i].caller,
  }));
  for (const pass of ['cold', 'reuse'] as const) {
    const result = await fixture.run(pass);
    if (pass === 'reuse') assert.equal(result.parseCacheHitFileCount, 2);
    comparePublishedCalls(expected, locatedCalls(result.graph), []);
  }
});

it('keeps unrelated JSDoc parameter types outside the function when a template is present', async () => {
  const files = {
    'models.js': `export class User { send() {} }
export class Owner { open() {} }`,
    'app.js': `import { User, Owner } from './models.js';
/** @template {Owner} T
 * @param {User} user
 * @param {T} owner
 * @param {User[]} users */
export function deliver(user, owner, users) {
  class User { send() {} }
  class Owner { open() {} }
  user.send();
  owner.open();
  users[0].send();
}
/** @template T
 * @param {User} user
 * @param {T} extra */
export const send = (user, extra) => {
  class User { send() {} }
  user.send();
  return extra;
};`,
  };
  const delivered = 'Function:app.js:deliver -> Method:models.js:';
  await assertCachedCalls(
    files,
    [
      delivered + 'User.send#0',
      delivered + 'Owner.open#0',
      delivered + 'User.send#0',
      'Function:app.js:send -> Method:models.js:User.send#0',
    ],
    ({ repoPath, usedWorkerPool, graph }) => {
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set(['send', 'open']),
      });
      assert.deepEqual(report.diagnostics, []);
      assert.equal(report.publishedCalls.length, 4);
      comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
    },
  );
});
