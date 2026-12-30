import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { javascriptReport } from '../../../javascript/compiler-report.mjs';
import { locatedCalls } from '../../../native/graph.mjs';
import { graphDeclaration } from '../../../gitnexus-report.mjs';
import { compareProject, comparePublishedCalls, publishedMethodOwners } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

const getterConfig = JSON.stringify({
  compilerOptions: {
    strict: true,
    target: 'ESNext',
    module: 'Preserve',
    allowJs: true,
    checkJs: true,
    noEmit: true,
    types: [],
  },
});

test('checks documented getter access before publishing calls to the returned closure', async () => {
  const files = {
    'lib.js': `// @ts-check
export class Service{
/** @private */
get closed(){return ()=>1}
/** @protected */
get shared(){return ()=>2}
get open(){return ()=>3}
/** @private */
static get hidden(){return ()=>4}
/** @protected */
static get inherited(){return ()=>5}
static get visible(){return ()=>6}
own(){return this.closed()+this.shared()+this.open()}
static own(){return this.hidden()+this.inherited()+this.visible()}
}`,
    'app.js': `// @ts-check
import { Service } from './lib.js'
export class Child extends Service{
read(){return this.closed()+this.shared()+this.open()}
static read(){return this.hidden()+this.inherited()+this.visible()}
other(){const x=new Service();return x.closed()+x.shared()+x.open()}
inheritedService(){return super.closed()+super.shared()+super.open()}
static inheritedService(){return super.hidden()+super.inherited()+super.visible()}
}
export function read(){const x=new Service();return x.closed()+x.shared()+x.open()}
export function inline(){return new Service().closed()+new Service().shared()+new Service().open()}
export function readStatic(){return Service.hidden()+Service.inherited()+Service.visible()}`,
  };
  const fn = 'Function:app.js:';
  const base = 'Method:lib.js:Service.own#0@';
  const child = 'Method:app.js:Child.';
  const target = ' -> Function:lib.js:Service.';
  const shared = target + 'shared.fn@5:20';
  const open = target + 'open.fn@6:18';
  const inherited = target + 'inherited.fn@10:30';
  const visible = target + 'visible.fn@11:28';
  const ownInstance = base + '13:0';
  const ownStatic = base + '14:0';
  const other = child + 'other#0';
  await assertCachedCalls(
    files,
    [
      ownInstance + target + 'closed.fn@3:20',
      ownStatic + target + 'hidden.fn@8:27',
      ...[ownInstance, child + 'read#0@4:0', child + 'inheritedService#0@7:0'].flatMap((caller) => [
        caller + shared,
        caller + open,
      ]),
      ...[ownStatic, child + 'read#0@5:0', child + 'inheritedService#0@8:0'].flatMap((caller) => [
        caller + inherited,
        caller + visible,
      ]),
      ...[other, fn + 'read', fn + 'inline'].flatMap((caller) => [
        caller + open,
        caller + ' -> Class:lib.js:Service',
      ]),
      fn + 'readStatic' + visible,
    ],
    ({ repoPath, graph, resolutionOutcomes, usedWorkerPool }) => {
      const denied = resolutionOutcomes?.filter((outcome) => outcome.kind === 'suppressed');
      assert.equal(denied?.length, 12);
      for (const outcome of denied) assert.equal(outcome.reason, 'overload-inapplicable');
      if (usedWorkerPool) return;
      const diagnostics = [
        '4:19 TS2341',
        '5:26 TS2341',
        '6:39 TS2341',
        '6:50 TS2446',
        '7:32 TS2341',
        '8:39 TS2341',
        '10:54 TS2341',
        '10:65 TS2445',
        '11:46 TS2341',
        '11:69 TS2445',
        '12:44 TS2341',
        '12:61 TS2445',
      ].map((at) => 'app.js:' + at);
      writeFixtureRepo(repoPath, { 'tsconfig.json': getterConfig });
      const { publishedCalls } = compilerReport(repoPath, diagnostics);
      // The compiler still reports the selected signature on an illegal
      // access. Account for each rejection at the exact diagnostic column.
      const rejected = new Set(
        denied.map(({ filePath, range, name }) => {
          const { startLine, startCol, endCol } = range;
          const column = endCol - 2 - name.length;
          assert.ok(
            diagnostics.some((d) => d.startsWith(filePath + ':' + startLine + ':' + column + ' ')),
          );
          return filePath + ':' + startLine + ':' + startCol;
        }),
      );
      assert.equal(rejected.size, diagnostics.length);
      const allowed = publishedCalls.filter(
        (call) => call.member && !rejected.has(call.file + ':' + call.start),
      );
      assert.equal(allowed.length, 18);
      const values = new Set(['fn_3_20', 'fn_5_20', 'fn_6_18', 'fn_8_27', 'fn_10_30', 'fn_11_28']);
      // Native edge locations identify each caller by its declaration. Include
      // the compiler's class, member name and static side for methods.
      const classes = new Map([
        ['Class:lib.js:Service', 'lib.js#2:7'],
        ['Class:app.js:Child', 'app.js#3:7'],
      ]);
      const callers = new Map<string, string>();
      for (const [id, owner] of publishedMethodOwners(graph)) {
        const method = graph.getNode(id);
        assert.ok(method);
        const position = graphDeclaration(method);
        const { name, isStatic } = method.properties;
        callers.set(
          position,
          JSON.stringify([classes.get(owner.id), isStatic === true, name, position]),
        );
      }
      const observed = locatedCalls(graph, values).map((call) => ({
        ...call,
        caller: callers.get(call.caller) ?? call.caller,
      }));
      comparePublishedCalls(allowed, observed, []);
    },
  );
});

for (const ext of ['ts', 'js']) {
  test('calls the closure read from an inherited or paired getter in ' + ext, async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-getter-body-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const base = 'base.' + ext;
    const app = 'app.' + ext;
    writeFixtureRepo(root, {
      'tsconfig.json': getterConfig,
      [base]: `export class Base {
  get task(){ return () => 8 }
  static get task(){ return () => 4 }
  get external(){ return Math.random }
  get apply()${ext === 'ts' ? ': (n: number) => number' : ''}{ return (n = 0) => n }
  set apply(${ext === 'ts' ? 'f: (n: number) => number' : 'f'}){}
  static get apply(){return () => 9}
  static own(){ return this.task() }
}
export class Middle extends Base {
  get task(){ return () => 10 }
}`,
      [app]: `import {Middle} from './base.js'
export class Derived extends Middle {
  parent(){return super.apply(3)}
  static parent(){return super.task()}
}
export function test(){
  const one = new Derived();
  one.task(); one.apply(1); one.external();
  Derived.task(); Derived.apply();
  new Derived().apply(2);
}`,
    });
    const {
      counts,
      pipeline: { graph },
    } = await compareProject(root, { workerPoolSize: 1 });
    assert.equal(counts.CALLS, 10);
    // The overriding accessor is a member. Calls on its value belong
    // to the closure, even when the setter accepts the same arity.
    assert.deepEqual(
      [...graph.iterRelationshipsByType('METHOD_OVERRIDES')]
        .map((e) => e.sourceId + ' -> ' + e.targetId)
        .sort(),
      [
        'Class:' + app + ':Derived -> Method:' + base + ':Middle.task#0',
        'Class:' + base + ':Middle -> Method:' + base + ':Base.task#0@2:2',
      ],
    );
  });

  test('keeps global calls distinct from same-named class methods in ' + ext, async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-bare-call-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = 'app.' + ext;
    writeFixtureRepo(root, {
      'tsconfig.json': getterConfig,
      [file]: `export class Box {
  check(){return parseInt('3')}
  direct(){return this.parseInt('3')}
  parseInt(arg=''){return 5}
  static checkValue(){return decodeURIComponent("x")}
  static directValue(){return this.decodeURIComponent("x")}
  static decodeURIComponent(arg=''){return arg}
}`,
    });
    const {
      counts,
      pipeline: { graph },
    } = await compareProject(root, { workerPoolSize: 1 });
    assert.equal(counts.CALLS, 2);
    const method = 'Method:' + file + ':Box.';
    assert.deepEqual(
      [...graph.iterRelationshipsByType('CALLS')]
        .map((edge) => edge.sourceId + ' -> ' + edge.targetId)
        .sort(),
      [
        method + 'direct#0 -> ' + method + 'parseInt#1',
        method + 'directValue#0 -> ' + method + 'decodeURIComponent#1',
      ],
    );
  });

  test(
    'invalidates replaced getter bodies without calling a conditional alternative in ' + ext,
    async () => {
      const file = 'edit.' + ext;
      const source = `class Changed {
  static get current(){return ()=>1}
  static {const self=this; Object.defineProperty(self, 'current', {value:null})}
  get call(){return ()=>2}
  get pick(){return Math.random() ? ()=>3 : ()=>4}
}
class Same {
  static get current(){return ()=>1}
  static { Object.defineProperty({}, 'current', { value: null }) }
}
class Direct {
  static get current(){return ()=>2}
  static { Object.defineProperty(this, 'current', {value:null}) }
}
export function live(){return Same.current()}
export function overwritten(){return Changed.current()}
export function direct(){return Direct.current()}
export function conditional(){return new Changed().pick()}
export function replaced(){const inst=new Changed(); Object.defineProperty(inst,'call',{value:Math.random});return inst.call()}
export function untouched(){const obj=new Changed();return obj.call()}`;
      const caller = 'Function:' + file + ':';
      const instance = ' -> Class:' + file + ':Changed';
      await assertCachedCalls({ [file]: source }, [
        caller + 'conditional' + instance,
        caller + 'replaced' + instance,
        caller + 'untouched' + instance,
        caller + 'untouched -> ' + caller + 'Changed.call.fn@3:20',
        caller + 'live -> ' + caller + 'Same.current.fn@7:30',
      ]);
    },
  );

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

  test(
    'calling a getter result keeps the accessor separate from the method in ' + ext,
    async (t) => {
      const app = 'app.' + ext;
      const lib = 'lib.' + ext;
      const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-getter-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      writeFixtureRepo(root, {
        'tsconfig.json': getterConfig,
        [lib]: `export class Keys {
  get [Symbol.iterator](){return Math.random}
  static get [Symbol.asyncIterator](){return Math.random}
  get fn(){return Math.random}
  static get run(){return Math.random}
  static [Symbol.iterator](){}
  [Symbol.asyncIterator](){}
  static fn(){}
  run(){}
}`,
        [app]: `import { Keys } from "./lib.js";
${ext === 'js' ? '/** @param {Keys} v */' : ''}
export function getters(v${ext === 'ts' ? ': Keys' : ''}) {
  v[Symbol.iterator](); Keys[Symbol.asyncIterator](); v.fn(); Keys.run();
}
${ext === 'js' ? '/** @param {Keys} v */' : ''}
export function methods(v${ext === 'ts' ? ': Keys' : ''}) {
  Keys[Symbol.iterator](); v[Symbol.asyncIterator](); Keys.fn(); v.run();
}`,
      });
      const {
        pipeline: { graph },
        counts,
      } = await compareProject(root, { workerPoolSize: 1 });
      assert.equal(counts.CALLS, 4);
      // Getter declarations stay owned by the class even though each
      // invoked value is Math.random from the standard library.
      const names = ['[Symbol.iterator]', '[Symbol.asyncIterator]', 'fn', 'run'];
      const method = (name: string, row: number) =>
        'Method:' + lib + ':Keys.' + name + '#0@' + row + ':2';
      const declared = new Set(
        [...graph.iterRelationshipsByType('HAS_METHOD')]
          .filter((e) => e.sourceId === 'Class:' + lib + ':Keys')
          .map((e) => e.targetId),
      );
      for (const [i, name] of names.entries()) {
        assert.ok(declared.has(method(name, 2 + i)));
        assert.ok(declared.has(method(name, 6 + i)));
      }
    },
  );

  test('retains getter evidence on literal objects and large classes in ' + ext, async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-getter-owner-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const padding = Array.from({ length: 36 }, (_, i) => 'm' + i + '(){}');
    writeFixtureRepo(root, {
      'tsconfig.json': getterConfig,
      ['app.' + ext]: `class Large {
  ${padding.join('\n  ')}
  get [Symbol.iterator](){return Math.random}
  static get run(){return Math.random}
  static [Symbol.iterator](){}
  run(){}
}
const object = {get [Symbol.iterator](){return Math.random}, get run(){return Math.random}};
const real = {[Symbol.iterator](){}, run(){}};
${ext === 'js' ? '/** @param {Large} v */' : ''}
export function invoke(v${ext === 'ts' ? ': Large' : ''}) {
  object[Symbol.iterator](); object.run(); v[Symbol.iterator](); Large.run();
  real[Symbol.iterator](); real.run(); Large[Symbol.iterator](); v.run();
}`,
    });
    const { counts } = await compareProject(root, { workerPoolSize: 1 });
    assert.equal(counts.CALLS, 4);
  });

  test(
    'calling a getter result with one argument never invokes its setter in ' + ext,
    async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-paired-accessor-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const param = ext === 'ts' ? 'value: typeof Math.sin' : 'value';
      writeFixtureRepo(root, {
        'tsconfig.json': getterConfig,
        ['app.' + ext]: `class Keys {
  get [Symbol.iterator]() { return Math.sin }
  set [Symbol.iterator](${param}) {}
  static set run(${param}) {}
  static get run() { return Math.sin }
  static [Symbol.iterator](n = 1) { return n }
  run(n = 1) { return n }
}
const object = {
  get [Symbol.iterator]() { return Math.sin }, set [Symbol.iterator](${param}) {},
  get run() { return Math.sin }, set run(${param}) {}
};
${ext === 'js' ? '/** @param {Keys} v */' : ''}
export function invoke(v${ext === 'ts' ? ': Keys' : ''}) {
  v[Symbol.iterator](1); Keys.run(2); object[Symbol.iterator](3); object.run(4);
  Keys[Symbol.iterator](5); v.run(6);
}`,
      });
      const { counts } = await compareProject(root, { workerPoolSize: 1 });
      assert.equal(counts.CALLS, 2);
    },
  );

  test('dots in a receiver key cannot select a global declaration in ' + ext, async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-dotted-key-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFixtureRepo(root, {
      'tsconfig.json': getterConfig,
      ['app.' + ext]: `class Keys { static run() {} }
const object = { get [Symbol.iterator]() { return Math.random }, get run() { return Math.random } };
const real = { [Symbol.iterator]() {}, ["Keys.run"]() {} };
${ext === 'js' ? '/** @param {any} opaque */' : ''}
export function invoke(opaque${ext === 'ts' ? ': any' : ''}) {
  const copy = object; copy[Symbol.iterator](); copy.run();
  opaque["Keys.run"](); opaque[Symbol.iterator]();
  real[Symbol.iterator](); real["Keys.run"](); Keys.run();
}`,
    });
    const { counts } = await compareProject(root, { workerPoolSize: 1 });
    assert.equal(counts.CALLS, 3);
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
