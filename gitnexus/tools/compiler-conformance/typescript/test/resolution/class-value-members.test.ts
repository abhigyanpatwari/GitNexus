import assert from 'node:assert/strict';
import { test } from 'node:test';
import { javascriptReport } from '../../../javascript/compiler-report.mjs';
import { locatedCalls } from '../../../native/graph.mjs';
import { comparePublishedCalls } from '../../check.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const ext of ['ts', 'js']) {
  test('a nested class and a file object retain separate method owners in ' + ext, async () => {
    const file = 'app.' + ext;
    const other = 'other.' + ext;
    const files = {
      [file]: `class Decoy { save() {} }
export function use() { Thing.save() }
export function nested() {
  class Thing { static save() {} }
  Thing.save();
}
export const Thing = { save() {} };
export const Other = { save() {} };
export function reversed() {
  class Other { save() {} invoke() { this.save() } }
}
export function after() { Other.save() }
export function indirect() { const save = Thing.save; save() }
export function isolated() {
  class Plain { static save() {} }
  Plain.save();
}
const Plain = 1;
const Normal = { save() {} };
export function plain() { Normal.save() }`,
      [other]: `export class Thing { save() {} }
export function single() {
  class Normal { static save() {} }
  Normal.save();
}`,
    };
    const fn = 'Function:' + file + ':';
    const method = 'Method:' + file + ':';
    await assertCachedCalls(
      files,
      [
        fn + 'use -> ' + method + 'Thing.save#0',
        fn + 'indirect -> ' + method + 'Thing.save#0',
        fn + 'nested -> ' + method + 'Thing@3:2.save#0',
        fn + 'after -> ' + method + 'Other.save#0',
        method + 'Other@9:2.invoke#0 -> ' + method + 'Other@9:2.save#0',
        fn + 'isolated -> ' + method + 'Plain.save#0',
        fn + 'plain -> ' + method + 'Normal.save#0',
        'Function:' + other + ':single -> Method:' + other + ':Normal.save#0',
      ],
      ({ graph, repoPath, usedWorkerPool }) => {
        if (!usedWorkerPool) return;
        // checkJs opens the same strict compiler project for both extensions
        // and records each class member at its exact declaration position.
        const report = javascriptReport({
          root: repoPath,
          files: Object.keys(files),
          names: new Set(['save']),
        });
        assert.deepEqual(report.diagnostics, []);
        assert.equal(report.publishedCalls.length, 8);
        comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
      },
    );
  });

  test('this and super bypass a same-name lexical callable in ' + ext, async () => {
    const file = 'calls.' + ext;
    const method = (name: string) => 'Method:' + file + ':' + name + '#0';
    const source = `const service = { save() {} };
const save = service.save;
class Base { save() {} }
export class Child extends Base {
  direct() { this.save() }
  optional() { this?.save() }
  inherited() { super.save() }
  grouped() { (this.save)() }
  lexical() { save() }
}`;
    await assertCachedCalls(
      { [file]: source },
      [
        ...['direct', 'optional', 'inherited', 'grouped'].map(
          (name) => method('Child.' + name) + ' -> ' + method('Base.save'),
        ),
        method('Child.lexical') + ' -> ' + method('service.save'),
      ],
      ({ graph, repoPath, usedWorkerPool }) => {
        if (!usedWorkerPool) return;
        const report = javascriptReport({
          root: repoPath,
          files: [file],
          names: new Set(['save']),
        });
        assert.deepEqual(report.diagnostics, []);
        assert.equal(report.publishedCalls.length, 5);
        comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
      },
    );
  });

  test('a class value and instance keep separate getter and field owners in ' + ext, async () => {
    const file = 'app.' + ext;
    const method = (name: string) => 'Method:' + file + ':' + name + '#0';
    const getter = (owner: string, modifier: string) => {
      const doc = ext === 'js' ? '/** @returns {' + owner + '} */ ' : '';
      const type = ext === 'ts' ? ': ' + owner : '';
      return doc + modifier + 'get active()' + type + ' { return new ' + owner + '(); }';
    };
    await assertCachedCalls(
      {
        [file]: `export {};
class Local { run() {} }
class Shared { run() {} }
class Mistake { run() {} }
class Owner {
  value = new Local();
  static value = new Shared();
  ${getter('Local', '')}
  ${getter('Shared', 'static ')}
  instance() { this.value.run(); }
  static direct() { this.value.run(); }
  read() { this.active.run(); }
  static readStatic() { this.active.run(); }
}
class Child extends Owner {
  static inherited() { this.active.run(); }
}
function access() { Child.value.run(); }
class Shadow {
  static get only() { return new Mistake(); }
  wrong() { this.only.run(); }
}
class Elsewhere {
  wrong() { this.active.run(); }
}`,
      },
      [
        'Class:' + file + ':Owner -> Class:' + file + ':Local',
        'Class:' + file + ':Owner -> Class:' + file + ':Shared',
        method('Owner.instance') + ' -> ' + method('Local.run'),
        method('Owner.direct') + ' -> ' + method('Shared.run'),
        method('Owner.read') + ' -> ' + method('Local.run'),
        method('Owner.readStatic') + ' -> ' + method('Shared.run'),
        method('Child.inherited') + ' -> ' + method('Shared.run'),
        'Function:' + file + ':access -> ' + method('Shared.run'),
        method('Owner.active') + (ext === 'ts' ? '@8:2' : '@8:26') + ' -> Class:' + file + ':Local',
        method('Owner.active') +
          (ext === 'ts' ? '@9:2' : '@9:27') +
          ' -> Class:' +
          file +
          ':Shared',
        method('Shadow.only') + ' -> Class:' + file + ':Mistake',
      ],
    );
  });

  test(
    'member names are not modifiers and same-line fields keep opposite sides in ' + ext,
    async () => {
      const file = 'app.' + ext;
      const method = (name: string) => 'Method:' + file + ':' + name + '#0';
      const field = 'Property:' + file + ':Container.';
      const source = `class First { run() {} }
class Last { run() {} }
class Local { run() {} }
class Container {
  static item = new First(); item = new Last();
  static = new Local();
  readonly = 1;
  instance() { this.item.run(); }
  literal() { this.static.run(); }
  static direct() { this.item.run(); }
}`;
      await assertCachedCalls(
        { [file]: source },
        [
          ...['First', 'Last', 'Local'].map(
            (name) => 'Class:' + file + ':Container -> Class:' + file + ':' + name,
          ),
          method('Container.instance') + ' -> ' + method('Last.run'),
          method('Container.literal') + ' -> ' + method('Local.run'),
          method('Container.direct') + ' -> ' + method('First.run'),
        ],
        ({ graph }) => {
          const properties = [...graph.iterNodes()].filter((node) => node.label === 'Property');
          assert.equal(properties.length, 4);
          for (const [id, isStatic] of [
            ['item@4:2', true],
            ['item@4:29', false],
            ['static', false],
            ['readonly', false],
          ] as const) {
            const data = graph.getNode(field + id)?.properties;
            assert.equal(data?.isStatic, isStatic, id);
            assert.equal(data?.isReadonly, false, id);
          }
        },
      );
    },
  );
}
