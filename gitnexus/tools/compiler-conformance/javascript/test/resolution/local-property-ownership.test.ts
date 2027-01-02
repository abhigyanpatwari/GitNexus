import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { javascriptReport } from '../../compiler-report.mjs';
import { compilerReport } from '../../../typescript/compiler-report.mjs';
import { assertCachedCalls, assertCallAt } from '../../../support/cached-calls.js';

it('excludes replaced static methods and their saved results across modules', async () => {
  const files = {
    'lib.ts': `export class First { read(){} }
export class Changed { static take():First { throw 0; } }
export class Named { static take():First { throw 0; } }
export class Clean { static take():First { throw 0; } }`,
    'write.ts': `import * as lib from './lib.js';
import { Changed } from './lib.js';
function next():lib.First { throw 1; }
Changed.take = next;
lib.Named.take = next;`,
    'app.ts': `import './write.js';
import { Changed, Clean, Named, First } from './lib.js';
function decoy(){ throw 2; }
export const unrelated = { take: decoy };
export function changed(){ return Changed.take().read(); }
export function named(){ return Named.take().read(); }
export function saved(){ const x=Changed.take(); return x.read(); }
export function clean(){ return Clean.take().read(); }
function replacement<T>(): T { throw 3; }
export function verify() {
  class Local { static take<T>(): T { throw 0; } }
  const earlier = Local.take<First>();
  Local.take = replacement;
  earlier.read();
  const later = Local.take<First>();
  later.read();
}
class Overloaded {
  static take(input: string): number;
  static take(input: number): number;
  static take(input: string | number) { return 0; }
}
function installed(input: string | number) { return 1; }
export function chained() {
  Overloaded.take = installed;
  return Overloaded.take(1).toFixed();
}`,
  };
  await assertCachedCalls(
    files,
    [
      'Function:app.ts:clean -> Method:lib.ts:Clean.take#0',
      'Function:app.ts:clean -> Method:lib.ts:First.read#0',
      'Function:app.ts:verify -> Method:app.ts:Local.take#0',
      'Function:app.ts:verify -> Method:lib.ts:First.read#0',
      'Function:app.ts:chained -> Function:app.ts:installed',
    ],
    ({ graph, repoPath, usedWorkerPool }) => {
      const ids = new Set(Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id));
      const ordered = 'rel:CALLS:Function:app.ts:verify->Method:';
      assert.ok(ids.has(ordered + 'app.ts:Local.take#0:12:18:12:37'));
      assert.ok(ids.has(ordered + 'lib.ts:First.read#0:14:2:14:16'));
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set<string>(),
      });
      assert.deepEqual(report.diagnostics, []);
    },
  );
});

it('uses the static member value through a renamed import', async () => {
  const files = {
    'lib.ts': 'export class Owner { static read() { return 0; } }',
    'app.ts': `import { Owner as Shared } from './lib.js';
function next() { return 3; }
export function imported() { Shared.read = next; const saved = Shared.read; return saved(); }
export function direct() { Shared.read = next; return Shared.read(); }`,
  };
  await assertCachedCalls(
    files,
    [
      'Function:app.ts:imported -> Function:app.ts:next',
      'Function:app.ts:direct -> Function:app.ts:next',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set<string>(),
      });
      assert.deepEqual(report.diagnostics, []);
    },
  );
});

function privateSignatures(files: Record<string, string>) {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-receiver-writes-'));
  const compilerOptions = {
    allowJs: true,
    checkJs: true,
    strict: true,
    noEmit: true,
    target: 'ES2023',
    module: 'ESNext',
    types: [],
  };
  try {
    writeFixtureRepo(root, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
    return compilerReport(root).publishedCalls;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const file of ['local.js', 'local.ts']) {
  const fn = (name: string) => 'Function:' + file + ':' + name;
  const call = (from: string, to: string) => fn(from) + ' -> ' + fn(to);

  it('keeps class assignments on their declared receiver and its aliases in ' + file, async () => {
    const field = file.endsWith('.ts') ? 'static take: () => number;' : '';
    const files = {
      [file]: `function first() { return 1; }
function second() { return 2; }
function decoy() { return -1; }
export const unrelated = { take: decoy };
class A { ${field} }
class B { ${field} }
A.take = first;
B.take = second;
class Child extends A {}
class Override extends A { static take() { return 3; } }
export function direct() { A.take = first; return A.take(); }
export function other() { B.take = second; return B.take(); }
export function inherited() { A.take = first; return Child.take(); }
export function override() { A.take = first; return Override.take(); }
export function copy() { const F = A; A.take = first; return F.take(); }
export function shadow() { const A = { take: second }; return A.take(); }
export function ordered() {
  class Local { ${field} }
  Local.take = first;
  const old = Local.take();
  Local.take = second;
  const current = Local.take();
  return [old, current];
}
export function invalidated() {
  class Changed { ${field} }
  Changed.take = first;
  const key = 'take';
  Changed[key] = second;
  return Changed.take();
}`,
    };
    const calls = [
      call('direct', 'first'),
      call('other', 'second'),
      call('copy', 'first'),
      call('inherited', 'first'),
      fn('override') + ' -> Method:' + file + ':Override.take#0',
      fn('shadow') + ' -> Property:' + file + ':shadow.take@15:39',
      call('shadow', 'second'),
      call('ordered', 'first'),
      call('ordered', 'second'),
      call('invalidated', 'second'),
    ];
    if (field) {
      for (const [from, owner] of [
        ['direct', 'A'],
        ['other', 'B'],
        ['copy', 'A'],
        ['inherited', 'A'],
        ['ordered', 'Local'],
        ['ordered', 'Local'],
        ['invalidated', 'Changed'],
      ])
        calls.push(fn(from) + ' -> Property:' + file + ':' + owner + '.take');
    }
    await assertCachedCalls(files, calls, ({ graph, repoPath, usedWorkerPool }) => {
      const ids = new Set(Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id));
      const ordered = 'rel:CALLS:' + fn('ordered') + '->';
      assert.ok(ids.has(ordered + fn('first') + ':20:14:20:26'));
      assert.ok(ids.has(ordered + fn('second') + ':22:18:22:30'));
      const current = 'rel:CALLS:' + fn('invalidated') + '->' + fn('second');
      assert.ok(ids.has(current + ':30:9:30:23'));
      const shadow = 'rel:CALLS:' + fn('shadow') + '->Property:' + file;
      assert.ok(ids.has(shadow + ':shadow.take@15:39:16:62:16:70'));
      if (field)
        assert.ok(
          ids.has('rel:CALLS:' + fn('copy') + '->Property:' + file + ':A.take:15:61:15:69'),
        );
      if (!usedWorkerPool) return;
      const report = javascriptReport({ root: repoPath, files: [file], names: new Set<string>() });
      assert.deepEqual(report.diagnostics, []);
    });
  });

  it(
    'excludes replaced static methods without hiding their reassigned callbacks in ' + file,
    async () => {
      const files = {
        [file]: `function installed() { return 1; }
function decoy() { return 2; }
export const unrelated = { take: decoy };
class Direct { static take() { return 0; } }
class Copied { static take() { return 0; } }
class Indexed { static take() { return 0; } }
class Changed { static take() { return 0; } }
class Clean { static take() { return 0; } }
class Inherit extends Direct {}
class Override extends Direct { static take() { return 3; } }
class Split { static take() { return 0; } take() { return 4; } }
export function direct() { Direct.take = installed; return Direct.take(); }
export function copy() { const C = Copied; C.take = installed; return Copied.take(); }
export function inherited() { Direct.take = installed; return Inherit.take(); }
export function override() { Direct.take = installed; return Override.take(); }
export function ordered() {
  class Local { static take() { return 0; } }
  const before = Local.take();
  Local.take = installed;
  const current = Local.take();
  return [before, current];
}
export function indexed() { const key = 'take'; Indexed[key] = installed; return Indexed.take(); }
export function assigned() { Object.assign(Changed, { take: installed }); return Changed.take(); }
export function clean() { return Clean.take(); }
export function split() { Split.take = installed; return new Split().take(); }
export function shadow() { const Clean = { take: installed }; return Clean.take(); }
class Unchanged { static take(){return 0;} static skip(){return 3;} }
class Removed { static take(){return 0;} }
class Replaced { static take(){return 0;} }
class Self { static take(){return 0;} static install(){this.take=installed;return this.take();} }
class Block { static take(){return 0;} static {this.take=installed;} }
export function retained() { const key='skip'; Unchanged[key]=installed; return Unchanged.take(); }
export function keep() { Reflect.set(Unchanged, 'other', installed); return Unchanged.take(); }
export function removed() { Reflect.deleteProperty(Removed, 'take'); return Removed.take(); }
export function replaced() { Reflect.set(Replaced, 'take', installed); return Replaced.take(); }
export function self() { return Self.install(); }
export function block() { return Block.take(); }
class Chained { static take() { return 0; } }
export function chained() { Chained.take = installed; return Chained.take().toFixed(); }`,
      };
      const method = (name: string) => 'Method:' + file + ':' + name + '#0';
      await assertCachedCalls(
        files,
        [
          call('direct', 'installed'),
          call('copy', 'installed'),
          call('inherited', 'installed'),
          fn('override') + ' -> ' + method('Override.take'),
          fn('ordered') + ' -> ' + method('Local.take'),
          call('ordered', 'installed'),
          call('indexed', 'installed'),
          call('assigned', 'installed'),
          fn('clean') + ' -> ' + method('Clean.take'),
          fn('split') + ' -> Class:' + file + ':Split',
          fn('split') + ' -> ' + method('Split.take') + '@11:42',
          fn('shadow') + ' -> Property:' + file + ':shadow.take@26:43',
          call('shadow', 'installed'),
          fn('retained') + ' -> ' + method('Unchanged.take'),
          fn('keep') + ' -> ' + method('Unchanged.take'),
          fn('self') + ' -> ' + method('Self.install'),
          method('Self.install') + ' -> ' + fn('installed'),
          call('chained', 'installed'),
        ],
        ({ graph, repoPath, usedWorkerPool }) => {
          const ids = new Set(
            Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id),
          );
          const ordered = 'rel:CALLS:' + fn('ordered') + '->';
          assert.ok(ids.has(ordered + method('Local.take') + ':18:17:18:29'));
          assert.ok(ids.has(ordered + fn('installed') + ':20:18:20:30'));
          const current = 'rel:CALLS:' + fn('indexed') + '->' + fn('installed');
          assert.ok(ids.has(current + ':23:81:23:95'));
          assertCallAt(graph, fn('assigned'), fn('installed'), '24:81:24:95');
          const shadow = 'rel:CALLS:' + fn('shadow') + '->Property:' + file;
          assert.ok(ids.has(shadow + ':shadow.take@26:43:27:69:27:81'));
          const install = 'rel:CALLS:' + method('Self.install') + '->';
          assert.ok(ids.has(install + fn('installed') + ':31:82:31:93'));
          if (!usedWorkerPool) return;
          // The signature still belongs to Self.take. The preceding write
          // determines which function runs at this particular call.
          assert.deepEqual(
            privateSignatures(files)
              .filter(({ start }) => start === '31:82')
              .map(({ end, caller, target }) => [end, caller, target]),
            [
              [
                '31:93',
                JSON.stringify([file + '#31:0', true, 'install', file + '#31:38']),
                JSON.stringify([file + '#31:0', true, 'take']),
              ],
            ],
          );
          const report = javascriptReport({
            root: repoPath,
            files: [file],
            names: new Set<string>(),
          });
          assert.deepEqual(report.diagnostics, []);
        },
      );
    },
  );

  it('tracks literal and const-key static writes through saved aliases in ' + file, async () => {
    const files = {
      [file]: `function first(){return 1}
function next(){return 2}
export function ordered(){
  class Table { static read(){return 0} }
  const alias=Table
  const before=alias.read
  Table['read']=first
  const saved=Table.read
  alias['read']=next
  const last=Table['read']
  return [before(),saved(),last()]
}
class Indexed { static read(){return 0} }
export function key(){
  const selected='read'
  Indexed[selected]=first
  const saved=Indexed.read
  return saved()
}
class Untouched { static read(){return 3} static skip(){return 4} }
export function other(){
  const selected='read'
  { const selected='skip'; Untouched[selected]=next }
  const saved=Untouched.read
  return saved()
}
export function grouped(){
  class Wrapped { static read(){return 0} }
  (Wrapped).read=next
  const saved=Wrapped.read
  return saved()
}`,
    };
    const method = (name: string) => 'Method:' + file + ':' + name + '.read#0';
    await assertCachedCalls(
      files,
      [
        fn('ordered') + ' -> ' + method('Table'),
        call('ordered', 'first'),
        call('ordered', 'next'),
        call('key', 'first'),
        fn('other') + ' -> ' + method('Untouched'),
        call('grouped', 'next'),
      ],
      ({ graph, repoPath, usedWorkerPool }) => {
        const calls = new Set(
          Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id),
        );
        const ordered = 'rel:CALLS:' + fn('ordered') + '->';
        assert.ok(calls.has(ordered + method('Table') + ':11:10:11:18'));
        assert.ok(calls.has(ordered + fn('first') + ':11:19:11:26'));
        assert.ok(calls.has(ordered + fn('next') + ':11:27:11:33'));
        if (usedWorkerPool) {
          const report = javascriptReport({
            root: repoPath,
            files: [file],
            names: new Set<string>(),
          });
          assert.deepEqual(report.diagnostics, []);
        }
      },
    );
  });

  it('uses the static member value at the read of each saved callable in ' + file, async () => {
    const files = {
      [file]: `function installed(){return 1;}
function next(){return 2;}
class Owner { static read(){return 0;} }
class Wrapped { static read(){return 0;} }
class Untouched { static read(){return 3;} }
export function replace() { Owner.read=installed; const saved=Owner.read; return saved(); }
export function wrapped() { (Wrapped.read)=next; return Wrapped.read(); }
export function ordered() {
  class Local { static read(){return 0;} }
  const earlier=Local.read;
  Local.read=installed;
  const current=Local.read;
  Local.read=next;
  const last=Local.read;
  return [earlier(),current(),last()];
}
export function clean(){const saved=Untouched.read; return saved();}
export function defer(){ class Deferred { static read(){return 0;} } const earlier = Deferred.read; Deferred.read=installed; return earlier(); }
export function nested(){ const Untouched={ read:installed };const saved=Untouched.read;return saved();}`,
    };
    const method = (name: string) => 'Method:' + file + ':' + name + '.read#0';
    await assertCachedCalls(
      files,
      [
        call('replace', 'installed'),
        call('wrapped', 'next'),
        fn('ordered') + ' -> ' + method('Local'),
        call('ordered', 'installed'),
        call('ordered', 'next'),
        fn('clean') + ' -> ' + method('Untouched'),
        fn('defer') + ' -> ' + method('Deferred'),
        call('nested', 'installed'),
      ],
      ({ graph, repoPath, usedWorkerPool }) => {
        const ids = new Set(Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id));
        const ordered = 'rel:CALLS:' + fn('ordered') + '->';
        assert.ok(ids.has(ordered + method('Local') + ':15:10:15:19'));
        assert.ok(ids.has(ordered + fn('installed') + ':15:20:15:29'));
        assert.ok(ids.has(ordered + fn('next') + ':15:30:15:36'));
        if (!usedWorkerPool) return;
        const report = javascriptReport({
          root: repoPath,
          files: [file],
          names: new Set<string>(),
        });
        assert.deepEqual(report.diagnostics, []);
      },
    );
  });

  it('keeps saved static reads on exact declarations across class aliases in ' + file, async () => {
    const extension = file.slice(file.lastIndexOf('.'));
    const source = 'source' + extension;
    const other = 'other' + extension;
    const files = {
      [source]: `export class Table { static read() { return 0; } }
export function installed() { return 1; }`,
      [other]: `export class Table { static read() { return 3; } }
export function installed() { return 4; }`,
      [file]: `import { Table as Main, Table as Peer, installed } from './source.js';
import { Table as Other, installed as competing } from './other.js';
function next() { return 2; }
export function reverse() {
  const X = Main;
  X.read = installed;
  const saved = Main.read;
  return saved();
}
export function forward() {
  const Y = Main;
  Main.read = installed;
  const saved = Y.read;
  return saved();
}
export function imported() {
  Peer.read = installed;
  const saved = Main.read;
  const separate = Other.read;
  return [saved(), separate()];
}
export function ordered() {
  class Local { static read() { return 0; } }
  const A = Local;
  const B = A;
  const prior = B.read;
  A.read = installed;
  const middle = Local.read;
  Local.read = next;
  const latest = B.read;
  return [prior(), middle(), latest()];
}
export function distinct() {
  const A = Main;
  const B = Other;
  A.read = installed;
  B.read = competing;
  const primary = Main.read;
  const second = Other.read;
  return [primary(), second()];
}
export function nested() {
  const A = Main;
  { const A = Other; A.read = competing; }
  const first = A.read;
  return first();
}
export function blocks() {
  const A = Main;
  A.read = installed;
  { const B = Main; const prior = B.read; B.read = competing; prior(); }
  const latest = Main.read;
  return latest();
}
export function branch(flag = true) {
  const A = Main;
  A.read = installed;
  if (flag) { const B = Main; B.read = competing; }
  const uncertain = Main.read;
  return uncertain();
}
export function laterCall() {
  const A = Main;
  A.read = installed;
  function mutate() { const B = Main; B.read = competing; }
  const saved = Main.read;
  return [saved(), mutate];
}`,
    };
    const installed = 'Function:' + source + ':installed';
    const original = 'Method:' + file + ':Local.read#0';
    await assertCachedCalls(
      files,
      [
        ...['reverse', 'forward', 'imported', 'ordered', 'distinct'].map(
          (name) => fn(name) + ' -> ' + installed,
        ),
        fn('imported') + ' -> Method:' + other + ':Table.read#0',
        fn('ordered') + ' -> ' + original,
        call('ordered', 'next'),
        fn('distinct') + ' -> Function:' + other + ':installed',
        fn('nested') + ' -> Method:' + source + ':Table.read#0',
        fn('blocks') + ' -> ' + installed,
        fn('blocks') + ' -> Function:' + other + ':installed',
        fn('laterCall') + ' -> ' + installed,
      ],
      ({ graph, repoPath, usedWorkerPool }) => {
        const ids = new Set(Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id));
        const ordered = 'rel:CALLS:' + fn('ordered') + '->';
        assert.ok(ids.has(ordered + original + ':31:10:31:17'));
        assert.ok(ids.has(ordered + installed + ':31:19:31:27'));
        assert.ok(ids.has(ordered + fn('next') + ':31:29:31:37'));
        if (!usedWorkerPool) return;
        const report = javascriptReport({
          root: repoPath,
          files: Object.keys(files),
          names: new Set<string>(),
        });
        assert.deepEqual(report.diagnostics, []);
      },
    );
  });

  it('keeps changed method aliases separate from unrelated registrations in ' + file, async () => {
    const other = file.endsWith('.js') ? 'other.js' : 'other.ts';
    const files = {
      [other]: 'function decoy() {}\nexport const unrelated = { save: decoy, run: decoy };',
      [file]: `function assigned() {}
export function copyWrite(flag = false) {
  const root = { save() {} };
  const copy = root;
  if (flag) copy.save = () => {};
  copy.save();
}
export function sourceWrite(flag = false) {
  const root = { save() {} };
  const copy = root;
  if (flag) { root.save = () => {}; }
  (copy.save)();
}
export function quoted(flag = false) {
  const root = { save() {} };
  const copy = root;
  if (flag) copy['save'] = () => {};
  copy['save']();
}
export function optional(flag = false) {
  const root = { save() {} };
  const copy = root;
  if (flag) copy.save = () => {};
  (copy)?.save?.();
}
export function known() {
  const root = { run() {} };
  const copy = root;
  copy.run = assigned;
  copy.run();
}
export function shadowed(flag = false) {
  const root = { run: () => {} };
  const copy = root;
  if (flag) copy.run = () => {};
  { const copy = { run: assigned }; copy.run(); }
  copy.run();
}
export function installed() {
  const root = { invoke() {} };
  const copy = root;
  Object.assign(copy, { invoke: assigned });
  copy.invoke();
}
export function registered() {
  const root = { request: assigned };
  const copy = root;
  copy.request();
}`,
    };
    await assertCachedCalls(
      files,
      [
        ...['known', 'shadowed', 'installed', 'registered'].map((name) => call(name, 'assigned')),
        fn('shadowed') + ' -> Property:' + file + ':shadowed.run@35:19',
        fn('registered') + ' -> Property:' + file + ':registered.request@45:17',
      ],
      ({ graph, repoPath, usedWorkerPool }) => {
        const shadowed = 'rel:CALLS:' + fn('shadowed') + '->Property:' + file;
        assert.ok(graph.getRelationship(shadowed + ':shadowed.run@35:19:36:36:36:46'));
        const request = 'rel:CALLS:' + fn('registered') + '->Property:' + file;
        assert.ok(graph.getRelationship(request + ':registered.request@45:17:48:2:48:16'));
        if (!usedWorkerPool) return;
        const report = javascriptReport({
          root: repoPath,
          files: Object.keys(files),
          names: new Set(['save']),
        });
        assert.deepEqual(report.diagnostics, []);
        // A conditional write can replace the declared method. Its signature
        // still belongs to this lexical object, never to the other module.
        assert.deepEqual(
          report.publishedCalls.map((site) => site.target),
          [3, 9, 15, 21].map((line) => file + '#' + line + ':17'),
        );
      },
    );
  });

  it(
    'keeps the exact owner of same-key properties on nonescaping const literals in ' + file,
    async () => {
      const property = (from: string, key: string) => fn(from) + ' -> Property:' + file + ':' + key;

      await assertCachedCalls(
        {
          [file]: `function selected() {}
function other() {}
function decoy() {}
const one = { run: selected };
const two = { run: other };
export const shared = { run: decoy };
export function first() { one.run(); }
export function second() { two.run(); }
export function sameKey() { const one = { run: other }; one.run(); }
export function alias() { const f = one.run; f(); }
export function third() { shared.run(); }
function handle() {}
const table = { handle };
const alternate = { handle: decoy };
export function byShorthand() { table.handle(); }
export function byPair() { alternate.handle(); }`,
        },
        [
          call('first', 'selected'),
          property('first', 'one.run'),
          call('second', 'other'),
          property('second', 'two.run'),
          call('sameKey', 'other'),
          property('sameKey', 'sameKey.run@8:42'),
          call('alias', 'selected'),
          call('third', 'decoy'),
          property('third', 'shared.run'),
          call('byShorthand', 'handle'),
          property('byShorthand', 'table.handle'),
          call('byPair', 'decoy'),
          property('byPair', 'alternate.handle'),
        ],
        ({ graph }) => {
          const sameKey = 'rel:CALLS:' + fn('sameKey') + '->Property:' + file;
          assert.ok(graph.getRelationship(sameKey + ':sameKey.run@8:42:9:56:9:65'));
        },
      );
    },
  );

  it('orders callback writes through chains and sibling copies in ' + file, async (t) => {
    const sites = [
      ['chained', 'second', '4:7', '9:9', '9:19'],
      ['siblings', 'second', '11:7', '16:9', '16:20'],
      ['throughRoot', 'second', '18:7', '23:9', '23:19'],
      ['literal', 'second', '25:7', '30:9', '30:22'],
      ['lastWrite', 'third', '32:7', '37:9', '37:19'],
      ['prior', 'first', '39:7', '42:17', '42:27'],
      ['guarded', 'first', '46:7', '50:9', '50:19'],
      ['ordered', 'second', '52:7', '57:9', '57:20'],
      ['direct', 'first', '59:7', '63:9', '63:20'],
    ] as const;
    const other = file.replace('local', 'other');
    const compilerOptions = {
      allowJs: true,
      checkJs: true,
      strict: true,
      noEmit: true,
      target: 'ES2023',
      module: 'ESNext',
      types: [],
    };
    const files = {
      [other]: 'function wrong() { return 0; }\nexport const other = { run: wrong };',
      [file]: `function first() { return 1; }
function second() { return 2; }
function third() { return 3; }
export function chained() {
  const root = { run: first };
  const copy = root;
  const alias = copy;
  alias.run = second;
  return copy.run();
}
export function siblings() {
  const root = { run: first };
  const left = root;
  const right = root;
  left.run = second;
  return right.run();
}
export function throughRoot() {
  const root = { run: first };
  const copy = root;
  const alias = copy;
  alias.run = second;
  return root.run();
}
export function literal() {
  const root = { run: first };
  const copy = root;
  const alias = copy;
  alias['run'] = second;
  return copy['run']();
}
export function lastWrite() {
  const root = { run: first };
  const copy = root;
  copy.run = second;
  root.run = third;
  return copy.run();
}
export function prior() {
  const root = { run: first };
  const copy = root;
  const result = copy.run();
  root.run = second;
  return result;
}
export function guarded() {
  const root = { run: first };
  const copy = root;
  { const alias = { run: third }; alias.run = second; }
  return copy.run();
}
export function ordered() {
  const root = { run: first };
  const copy = root;
  const alias = copy;
  copy.run = second;
  return alias.run();
}
export function direct() {
  const root = { run: first };
  const copy = root;
  const alias = copy;
  return alias.run();
}`,
    };
    const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-copy-owners-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFixtureRepo(root, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
    // TS keeps the initial function signature after a write through an alias.
    // Check its declaration independently of the value installed at each call.
    const report = compilerReport(root);
    assert.deepEqual(
      report.publishedCalls.map(({ start, end, caller, target }) => [start, end, caller, target]),
      sites.map(([, , owner, start, end]) => [start, end, file + '#' + owner, file + '#1:0']),
    );

    await assertCachedCalls(
      files,
      [
        ...sites.map(([from, to]) => call(from, to)),
        fn('guarded') + ' -> Property:' + file + ':guarded.run@46:17',
        fn('direct') + ' -> Property:' + file + ':direct.run@59:17',
      ],
      ({ graph }) => {
        for (const [from, to, , start, end] of sites) {
          assertCallAt(graph, fn(from), fn(to), start + ':' + end);
        }
      },
    );
  });

  it(
    'orders writes from immediately invoked functions through local copies in ' + file,
    async (t) => {
      const files = {
        [file]: `function first() { return 1; }
function second() { return 2; }
export function invoke() {
  const obj = {run: first};
  const copy = obj;
  (() => { obj.run = second; })();
  return copy.run();
}
export function before() {
  const obj = {run: first};
  const copy = obj;
  const value = copy.run();
  (function () { /* write */ copy['run'] = second; })();
  return value + obj.run();
}
export function conditional() {
  const obj = {run: first};
  const copy = obj;
  if (Math.random() > 0.5) (() => { obj.run = second; })();
  return copy.run();
}
export function nested() {
  const obj = {run: first};
  const copy = obj;
  (() => { if (Math.random() > 0.5) obj.run = second; })();
  return copy.run();
}
export function deferred() {
  const obj = {run: first};
  const copy = obj;
  const write = () => { obj.run = second; };
  return copy.run();
}
export function asyncWrite() {
  const obj = {run: first};
  const copy = obj;
  (async () => { if (Math.random() > 0.5) await 0; obj.run = second; })();
  return copy.run();
}
export function shadow() {
  const obj = {run: first};
  const copy = obj;
  ((obj = {run: first}) => { obj.run = second; })();
  return copy.run();
}`,
      };
      // TypeScript keeps the initializer's signature on each run() read. The final
      // columns identify which values can actually reach that exact invocation.
      const sites = [
        ['invoke', '3:7', '6:2', '6:33', '6:3', 'invoke.fn@5:3'],
        ['invoke', '3:7', '7:9', '7:19', '1:0', 'second'],
        ['before', '9:7', '12:16', '12:26', '1:0', 'first'],
        ['before', '9:7', '13:2', '13:55', '13:3', 'before.fn@12:3'],
        ['before', '9:7', '14:17', '14:26', '1:0', 'second'],
        ['conditional', '16:7', '19:27', '19:58', '19:28', 'conditional.fn@18:28'],
        ['conditional', '16:7', '20:9', '20:19', '1:0', 'first', 'second'],
        ['nested', '22:7', '25:2', '25:58', '25:3', 'nested.fn@24:3'],
        ['nested', '22:7', '26:9', '26:19', '1:0', 'first', 'second'],
        ['deferred', '28:7', '32:9', '32:19', '1:0', 'first'],
        ['asyncWrite', '34:7', '37:2', '37:73', '37:3', 'asyncWrite.fn@36:3'],
        ['asyncWrite', '34:7', '38:9', '38:19', '1:0', 'first', 'second'],
        ['shadow', '40:7', '43:2', '43:51', '43:3', 'shadow.fn@42:3'],
        ['shadow', '40:7', '44:9', '44:19', '1:0', 'first'],
      ] as const;
      const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-immediate-write-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const compilerOptions = {
        allowJs: true,
        checkJs: true,
        strict: true,
        noEmit: true,
        target: 'ES2023',
        types: [],
      };
      writeFixtureRepo(root, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
      assert.deepEqual(
        compilerReport(root).publishedCalls.map(({ caller, start, end, target }) => [
          caller,
          start,
          end,
          target,
        ]),
        sites.map(([, owner, start, end, target]) => [
          file + '#' + owner,
          start,
          end,
          file + '#' + target,
        ]),
      );
      await assertCachedCalls(
        files,
        [
          ...sites.flatMap(([from, , , , , ...targets]) => targets.map((to) => call(from, to))),
          fn('deferred') + ' -> Property:' + file + ':deferred.run@28:15',
          fn('shadow') + ' -> Property:' + file + ':shadow.run@40:15',
        ],
        ({ graph }) => {
          for (const [from, , start, end, , ...targets] of sites) {
            for (const to of targets) {
              const id = 'rel:CALLS:' + fn(from) + '->' + fn(to) + ':' + start + ':' + end;
              assert.ok(graph.getRelationship(id), id);
            }
          }
          assertCallAt(
            graph,
            fn('deferred'),
            'Property:' + file + ':deferred.run@28:15',
            '32:9:32:19',
          );
          assertCallAt(graph, fn('shadow'), 'Property:' + file + ':shadow.run@40:15', '44:9:44:19');
          const use = 'rel:USES:' + fn('invoke.fn@5:3') + '->' + fn('second') + ':6:21:6:27';
          assert.ok(graph.getRelationship(use), use);
        },
      );
    },
  );

  it('keeps saved methods from private copies at extraction time in ' + file, async () => {
    const typed = file.endsWith('.ts');
    const sites = [
      ['beforeWrite', 'first', '9:9', '9:16'],
      ['afterWrite', 'second', '16:9', '16:16'],
      ['fromCopy', 'second', '23:9', '23:16'],
      ['manyCopies', 'second', '32:9', '32:16'],
      ['decoy', 'first', '37:56', '37:63'],
      ['shadow', 'first', '44:9', '44:16'],
      // The copy and the original still share the same writable slot.
      ['conditional', 'first', '51:9', '51:16'],
      ['conditional', 'second', '51:9', '51:16'],
    ] as const;
    await assertCachedCalls(
      {
        [file]: `function first() { return 1; }
function second() { return 2; }
function third() { return 3; }
export function beforeWrite() {
  const obj = {run:first};
  const copy = obj;
  const saved = copy.run;
  obj.run = second;
  return saved();
}
export function afterWrite() {
  const obj = {run:first};
  const copy = obj;
  copy.run = second;
  const saved = obj.run;
  return saved();
}
export function fromCopy() {
  const obj = {run:first};
  const copy = obj;
  obj['run'] = second;
  const saved = copy.run;
  return saved();
}
export function manyCopies() {
  const obj = {run:first};
  const copy = obj;
  const alias = copy;
  const sibling = obj;
  alias.run = second;
  const saved = sibling.run;
  return saved();
}
export function decoy() {
  const obj = {run:first};
  const copy = obj;
  { const first = third; const saved = copy.run; return saved(); }
}
export function shadow() {
  const obj = {run:first};
  const copy = obj;
  { const alias = {run:third}; alias.run = second; }
  const saved = copy.run;
  return saved();
}
export function conditional(flag${typed ? ':boolean' : ''}) {
  const obj = {run:first};
  const copy = obj;
  if (flag) copy.run = second;
  const saved = obj.run;
  return saved();
}
export function computed(key${typed ? ":'run'|'skip'" : ''}) {
  const obj = {run:first,skip:third};
  const copy = obj;
  obj[key] = second;
  const saved = copy.run;
  return saved();
}
export function exposed(expose${typed ? ':(obj:{run:()=>number})=>void' : ''}) {
  const obj = {run:first};
  const copy = obj;
  expose(obj);
  const saved = copy.run;
  return saved();
}`,
      },
      sites.map(([owner, target]) => call(owner, target)),
      ({ graph }) => {
        for (const [owner, target, start, end] of sites) {
          const id = 'rel:CALLS:' + fn(owner) + '->' + fn(target) + ':' + start + ':' + end;
          assert.ok(graph.getRelationship(id), id);
        }
      },
    );
  });

  it('stops at receiver effects and retains earlier snapshots in ' + file, async () => {
    const self = file.endsWith('.ts') ? ': {run:()=>number}' : '';
    await assertCachedCalls(
      {
        [file]: `function first() { return 1; }
function second() { return 2; }
function third() { return 3; }
/** @this {{run:()=>number}} */
function replace(${self ? 'this' + self : ''}) { this.run = second; }
export function viaCopy() {
  const obj = {run:first,replace};
  const copy = obj;
  copy.replace();
  const saved = copy.run;
  return saved();
}
export function viaRoot() {
  const obj = {run:first,replace};
  const copy = obj;
  obj.replace();
  const saved = copy.run;
  return saved();
}
export function getter() {
  const obj = {run:first,get self(){this.run = second;return 1;}};
  const copy = obj;
  const side = copy.self;
  const saved = copy.run;
  return saved();
}
export function beforeEscape() {
  const obj = {run:first};
  const copy = obj;
  const saved = copy.run;
  replace.call(copy);
  return saved();
}
export function afterEscape() {
  const obj = {run:first};
  const copy = obj;
  replace.call(obj);
  const saved = copy.run;
  return saved();
}
export function betweenWrites() {
  const obj = {run:first};
  const copy = obj;
  copy.run = second;
  const saved = copy.run;
  copy.run = third;
  return saved();
}
export function nestedWriter() {
  const obj = {run:first};
  const copy = obj;
  { const second = third; copy.run = second; const saved = copy.run; return saved(); }
}`,
      },
      [
        fn('viaCopy') + ' -> Property:' + file + ':viaCopy.replace@6:25',
        fn('viaRoot') + ' -> Property:' + file + ':viaRoot.replace@13:25',
        call('viaCopy', 'replace'),
        call('viaRoot', 'replace'),
        call('viaCopy', 'second'),
        call('viaRoot', 'second'),
        call('beforeEscape', 'first'),
        call('betweenWrites', 'second'),
        call('nestedWriter', 'third'),
      ],
      ({ graph }) => {
        for (const [caller, target, span] of [
          ['viaCopy', 'second', '11:9:11:16'],
          ['viaRoot', 'second', '18:9:18:16'],
          ['beforeEscape', 'first', '32:9:32:16'],
          ['betweenWrites', 'second', '47:9:47:16'],
          ['nestedWriter', 'third', '52:76:52:83'],
        ]) {
          const id = 'rel:CALLS:' + fn(caller) + '->' + fn(target) + ':' + span;
          assert.ok(graph.getRelationship(id), id);
        }
      },
    );
  });

  it('orders private property replacements without sharing their keys in ' + file, async () => {
    const typed = file.endsWith('.ts');
    const receiver = typed ? ': { cb: () => void }' : '';
    const replaceable = typed ? ': { run?: () => void }' : '';

    await assertCachedCalls(
      {
        [file]: `function first() {}
function next() {}
export function nested(obj${receiver}) {
  {
    const obj = { cb: first };
    obj.cb();
    ((obj)).cb = next;
    (obj).cb();
    obj.cb = first;
    obj.cb();
  }
  obj.cb();
}
export function inBlock() {
  const obj = { cb: first };
  { const guard = 0; obj.cb = next; }
  obj.cb();
}
export function replaced() {
  let obj${replaceable} = {};
  obj.run = first;
  obj.run();
  obj = {};
  obj.run?.();
  obj.run = next;
  obj.run();
}
function supply() {
  const obj = { invoke: first, value: 0 };
  obj.value = 1;
  return (obj);
}
export function consume() { const obj = supply(); obj.invoke(); }`,
        [typed ? 'other.ts' : 'other.js']: `export function outside(obj${receiver}) { obj.cb(); }`,
      },
      [
        call('nested', 'first'),
        call('nested', 'next'),
        call('nested', 'first'),
        call('inBlock', 'next'),
        call('replaced', 'first'),
        call('replaced', 'next'),
        call('consume', 'supply'),
        call('consume', 'first'),
      ],
      ({ graph }) => {
        const ordered = Array.from(graph.iterRelationshipsByType('CALLS'))
          .filter((edge) => edge.sourceId === fn('nested'))
          .map((edge) => edge.id)
          .sort();
        const target = (name: string, range: string) =>
          'rel:CALLS:' + fn('nested') + '->' + fn(name) + ':' + range;
        assert.deepEqual(
          ordered,
          [
            target('first', '6:4:6:12'),
            target('next', '8:4:8:14'),
            target('first', '10:4:10:12'),
          ].sort(),
        );
      },
    );
  });

  it('selects a named writer on the same private receiver in ' + file, async () => {
    const files = {
      [file]: `function first(){return 1}
function second(){return 2}
function third(){return 3}
/** @this {{run:()=>number}} */
function replace(${file.endsWith('.ts') ? 'this:{run:()=>number}' : ''}){this.run=second}
export function copy(){const box={run:first,replace};const copy=box;copy.replace();return copy.run()}
export function payload(){const box={run:first,replace};const copy=box;box.replace();return copy.run()}
export function access(){const box={run:first,swap:replace};const copy=box;copy.swap();return box.run()}
export function lexical(){const box={run:first,replace};const copy=box;copy.replace();{function second(){return 0};return box.run()}}
export function local(){function replace(){return false}const box={run:first,replace};const copy=box;box.replace();return copy.run()}
export function random(flag=true){const box={run:first,replace};const copy=box;if(flag)copy.replace();return copy.run()}
export function viaCall(){const box={run:first};const copy=box;replace.call(copy);return copy.run()}
export function escaped(){const box={run:first};const copy=box;replace.call(box);return copy.run()}
export function bare(){const box={run:first};replace.call(box);return box.run()}
export function earlier(){const box={run:first};const copy=box;const value=box.run();replace.call(copy);return value}
export function getter(){const box={run:first,get change(){this.run=second;return 1}};const copy=box;const x=copy.change;return box.run()}`,
    };
    const writes = [
      ['copy', 'replace', '5:44', '6:68:6:82'],
      ['payload', 'replace', '6:47', '7:71:7:84'],
      ['access', 'swap', '7:46', '8:75:8:86'],
      ['lexical', 'replace', '8:47', '9:71:9:85'],
      ['local', 'replace', '9:77', '10:101:10:114'],
      ['random', 'replace', '10:55', '11:87:11:101'],
    ] as const;
    const sites = [
      ['copy', 'second', '6:90:6:100'],
      ['payload', 'second', '7:92:7:102'],
      ['access', 'second', '8:94:8:103'],
      ['lexical', 'second', '9:122:9:131'],
      ['local', 'first', '10:122:10:132'],
      ['earlier', 'first', '15:75:15:84'],
    ] as const;
    const signatures = privateSignatures(files).filter(({ target }) => target === file + '#1:0');
    assert.deepEqual(
      signatures.map(({ caller, start, end }) => [caller, start, end]),
      [
        [90, 100],
        [92, 102],
        [94, 103],
        [122, 131],
        [122, 132],
        [109, 119],
        [89, 99],
        [88, 98],
        [70, 79],
        [75, 84],
        [128, 137],
      ].map(([start, end], i) => [
        file + '#' + (i + 6) + ':7',
        i + 6 + ':' + start,
        i + 6 + ':' + end,
      ]),
    );
    const property = (name: string) => 'Property:' + file + ':' + name;
    const pairs: [string, string, string][] = [
      [fn('local'), property('local.run@9:67'), '10:122:10:132'],
    ];
    for (const [caller, member, at, span] of writes) {
      pairs.push([fn(caller), property(caller + '.' + member + '@' + at), span]);
      pairs.push([fn(caller), fn(caller === 'local' ? 'local.replace@9:24' : 'replace'), span]);
    }
    for (const [from, to, span] of sites) pairs.push([fn(from), fn(to), span]);
    await assertCachedCalls(
      files,
      pairs.map(([from, to]) => from + ' -> ' + to),
      ({ graph }) => {
        for (const [from, to, span] of pairs) {
          assertCallAt(graph, from, to, span);
        }
      },
    );
  });

  it('binds Object.assign registrations to the named destination in ' + file, async () => {
    const ts = file.endsWith('.ts');
    const parameter = (name: string) => (ts ? name + ':any' : '/** @type {any} */ ' + name);
    const formal = parameter('item');
    const doc = ts ? '' : '/** @param {Entry} item */ ';
    const typed = ts ? 'item:Entry' : 'item';
    const files = {
      [file]: `function firstCallback(){return 1}
function secondCallback(){return 2}
function shadowed(){return 3}
function standalone(){return 4}
function written(){return 5}
export function first(${formal}){Object.assign(item,{run:firstCallback});return item.run()}
export function second(${formal}){Object.assign(/* owner */ (item),{run:secondCallback});return item.run()}
export function decoy(${formal}){return item.run()}
export function shadow(${parameter('Object')},${formal}){Object.assign(item,{run:shadowed});return item.run()}
export function ordinary(${formal}){item.run=written;return item.run()}
export function local(){const holder={run:standalone};return holder.run()}
export function copied(){const root={run:standalone};const copy=root;Object.assign(/* owner */ (copy),{run:firstCallback});return root.run()}
export function mixed(${formal}){item.run=written;Object.assign(item,{run:secondCallback});return item.run()}
export function repeated(${formal}){Object.assign(item,{run:secondCallback});Object.assign(item,{run:firstCallback});return item.run()}
export function ordered(${formal}){Object.assign(item,{run:firstCallback},{run:secondCallback});return item.run()}
export function opaque(${formal},${parameter('extra')}){Object.assign(item,{run:shadowed},extra);return item.run()}
class Entry{run(){return 6}}
${doc}export function typed(${typed}){Object.assign(item,{run:secondCallback});return item.run()}
${doc}export function untouched(${typed}){return item.run()}
${doc}export function direct(${typed}){item.run=firstCallback;return item.run()}
export function escaped(${formal}){Obj\\u0065ct.ass\\u0069gn(item,{run:firstCallback});return item.run()}
export function grouped(){const root={run:standalone};const view=root;(Object).assign(view,{run:secondCallback});return root.run()}
export function masked(${formal},${parameter('other')}){Object.assign(item,{run:firstCallback});Object.assign(item,{run:other});return item.run()}
export function clear(${formal}){Object.assign(item,{run:secondCallback});Object.assign(item,{run:null});return item.run?.()}
export function reset(${formal},${parameter('other')}){Object.assign(item,{run:firstCallback});item=other;return item.run()}
export function renew(${formal},${parameter('other')}){Object.assign(item,{run:firstCallback});item=other;Object.assign(item,{run:secondCallback});return item.run()}
export function early(${formal},${parameter('other')}){Object.assign(item,{run:firstCallback});const result=item.run();item=other;return result}
export function opaqueAfter(${formal},${parameter('other')}){Object.assign(item,{run:firstCallback});Object.assign(item,{run:secondCallback},other);return item.run()}
export function restored(${formal}){const view=item;Object.assign(item,{run:secondCallback});item=view;return item.run()}
export function unreachable(${formal},${parameter('other')}){Object.assign(item,{run:firstCallback});if(false)item=other;return item.run()}
export function different(${formal},${parameter('other')}){const view=other;Object.assign(item,{run:firstCallback});item=view;return item.run()}`,
    };
    // The compiler retains the structural signature after a field write.
    // The executable target changes only on the receiver that was written.
    const method = JSON.stringify([file + '#17:0', false, 'run']);
    const at = ts ? ':7' : ':34';
    const expected = [
      [file + '#11:7', '11:61', '11:73', file + '#4:0'],
      [file + '#12:7', '12:130', '12:140', file + '#4:0'],
      [file + '#18' + at, ts ? '18:82' : '18:103', ts ? '18:92' : '18:113', method],
      [file + '#19' + at, ts ? '19:45' : '19:66', ts ? '19:55' : '19:76', method],
      [file + '#20' + at, ts ? '20:65' : '20:86', ts ? '20:75' : '20:96', method],
      [file + '#22:7', '22:120', '22:130', file + '#4:0'],
    ];
    assert.deepEqual(
      privateSignatures(files).map(({ caller, start, end, target }) => [
        caller,
        start,
        end,
        target,
      ]),
      expected,
    );
    await assertCachedCalls(
      files,
      [
        call('first', 'firstCallback'),
        call('second', 'secondCallback'),
        call('ordinary', 'written'),
        call('local', 'standalone'),
        fn('local') + ' -> Property:' + file + ':local.run@10:38',
        call('copied', 'firstCallback'),
        call('mixed', 'secondCallback'),
        call('repeated', 'firstCallback'),
        call('ordered', 'secondCallback'),
        call('typed', 'secondCallback'),
        fn('untouched') + ' -> Method:' + file + ':Entry.run#0',
        call('direct', 'firstCallback'),
        call('escaped', 'firstCallback'),
        call('grouped', 'secondCallback'),
        call('renew', 'secondCallback'),
        call('early', 'firstCallback'),
        call('restored', 'secondCallback'),
        call('unreachable', 'firstCallback'),
      ],
      ({ graph }) => {
        assertCallAt(graph, fn('typed'), fn('secondCallback'), expected[2].slice(1, 3).join(':'));
        const uses = Array.from(graph.iterRelationshipsByType('USES')).filter(
          (e) => e.targetId === fn('shadowed'),
        );
        assert.equal(uses.length, 2);
      },
    );
  });

  it('orders direct object assignments on private receivers in ' + file, async () => {
    const files = {
      [file]: `function initial(){return 1}
function final(){return 2}
export function copy(){
 const root={run:initial};const dup=root;Object.assign(dup,{run:final});return dup.run()
}
export function own(){const root={run:initial};Object.assign(root,{run:final});return root.run()}
export function source(){const root={run:initial};const view=root;Object.assign(view,{run:final});return root.run()}
export function sibling(){const root={run:initial};const view=root;Object.assign(view,{other:final});return root.run()}
export function early(){const root={run:initial};const view=root;const saved=view.run();Object.assign(view,{run:final});return saved}
export function reused(){const root={run:initial};const view=root;Object.assign(view,{run:final});view.run=initial;return root.run()}
export function hidden(){const Object={assign(box={},fields={}){}};const root={run:initial};Object.assign(root,{run:final});return root.run()}
export function method(){const root={run(){return 1}};const view=root;Object.assign(view,{run:final});return view.run()}`,
    };
    const pairs = [
      ['copy', 'final', '4:79:4:88'],
      ['own', 'final', '6:86:6:96'],
      ['source', 'final', '7:105:7:115'],
      ['sibling', 'initial', '8:108:8:118'],
      ['early', 'initial', '9:77:9:87'],
      ['reused', 'initial', '10:122:10:132'],
      ['method', 'final', '12:109:12:119'],
    ] as const;
    const signatures = privateSignatures(files).filter(({ target }) => target === file + '#1:0');
    assert.deepEqual(
      signatures.map(({ start, end }) => start + ':' + end),
      [
        '4:79:4:88',
        '6:86:6:96',
        '7:105:7:115',
        '8:108:8:118',
        '9:77:9:87',
        '10:122:10:132',
        '11:131:11:141',
      ],
    );
    await assertCachedCalls(
      files,
      [
        ...pairs.map(([from, to]) => call(from, to)),
        fn('hidden') + ' -> Method:' + file + ':hidden.assign@10:39#2',
      ],
      ({ graph }) => {
        for (const [from, to, span] of pairs) {
          assertCallAt(graph, fn(from), fn(to), span);
        }
      },
    );
  });

  it('keeps callable replacement writes in their enclosing scope in ' + file, async () => {
    const files = {
      [file]: `function first(){return 1}
function last(){return 3}
async function asyncFirst(){return 1}
export function direct(){const box={run:first};box.run=()=>2;return box.run()}
export function copied(){const box={run:first};const copy=box;copy.run=()=>2;return box.run()}
export function renamed(){const box={run:first};const copy=box;box.run=function changed(){return 2};return copy.run()}
export function later(){const box={run:first};box.run=()=>2;box.run=last;return box.run()}
export function earlier(){const box={run:first};const value=box.run();box.run=()=>2;return value}
export function branch(flag=true){const box={run:first};if(flag)box.run=()=>2;return box.run()}
export function shadow(){const box={run:first};box.run=function box(){return 2};return box.run()}
export function parentheses(){const box={run:first};box.run=(()=>2);return box.run()}
export function value(){const box={run:first};box.run=last;return box.run()}
export async function asyncFn(){const box={run:asyncFirst};box.run=async()=>2;return box.run()}`,
    };
    // A declaration signature can outlive the value in a property. The
    // replacement's own function scope must not hide the write from its caller.
    const sites: [string, number, number, string?][] = [
      ['direct', 68, 77],
      ['copied', 84, 93],
      ['renamed', 107, 117],
      ['later', 80, 89, 'last'],
      ['earlier', 60, 69, 'first'],
      ['branch', 85, 94, 'first'],
      ['shadow', 87, 96],
      ['parentheses', 75, 84],
      ['value', 66, 75, 'last'],
      ['asyncFn', 85, 94],
    ];
    const calls: string[] = [];
    const spans: string[] = [];
    const expected = sites.map(([from, start, end, to], i) => {
      const line = i + 4;
      const caller = file + '#' + line + ':7';
      const at = line + ':' + start;
      const until = line + ':' + end;
      if (to) {
        calls.push(call(from, to));
        spans.push('rel:CALLS:' + fn(from) + '->' + fn(to) + ':' + at + ':' + until);
      }
      return [caller, at, until, file + (from === 'asyncFn' ? '#3:0' : '#1:0')];
    });
    assert.deepEqual(
      privateSignatures(files).map(({ caller, start, end, target }) => [
        caller,
        start,
        end,
        target,
      ]),
      expected,
    );
    await assertCachedCalls(files, calls, ({ graph }) => {
      for (const id of spans) assert.ok(graph.getRelationship(id), id);
    });
  });

  it('distinguishes bound functions from private receiver copies in ' + file, async () => {
    const files = {
      [file]: `function first(){return 1}
function second(){return 2}
function third(){return 3}
export function copy(){const root={run:first};const copy=root;copy.run=third;const fn=root.run.bind(null);return fn()}
export function orig(){const root={run:first};const copy=root;root.run=third;const fn=copy.run.bind(null);return fn()}
export function ahead(){const root={run:first};const copy=root;const fn=root.run.bind(null);copy.run=third;return fn()}
export function unsafe(){const root={run:first};const copy=root;const alias=copy.run;Object.defineProperty(alias,'bind',{value:()=>third});const fn=root.run.bind(null);return fn()}
export function own(){const root={run:first};const copy=root;const alias=root.run;Object.defineProperty(alias,'bind',{value:()=>third});const fn=copy.run.bind(null);return fn()}
export function shadow(){const root={run:first};const copy=root;const alias=copy.run;{const alias=second;Object.defineProperty(alias,'bind',{value:()=>third})}const fn=root.run.bind(null);return fn()}
export function secondcopy(){const root={run:first};const copy=root;const other=copy;other.run=third;const fn=root.run.bind(null);return fn()}
export function replaceDirect(){const root={run:first};const copy=root;copy.run.bind=()=>third;const fn=root.run.bind(null);return fn()}`,
    };
    const cases: [string, number, string?][] = [
      ['copy', 113, 'third'],
      ['orig', 113, 'third'],
      ['ahead', 114, 'first'],
      ['unsafe', 175],
      ['own', 172],
      ['shadow', 195, 'first'],
      ['secondcopy', 137, 'third'],
      ['replaceDirect', 131],
    ];
    // The compiler keeps first's signature. An own bind can return something
    // else, even if it was installed through the other private name.
    const signatures = cases.map(([, col], i) => [
      file + '#' + (i + 4) + ':7',
      i + 4 + ':' + col,
      i + 4 + ':' + (col + 4),
      file + '#1:0',
    ]);
    assert.deepEqual(
      privateSignatures(files).map(({ caller, start, end, target }) => [
        caller,
        start,
        end,
        target,
      ]),
      signatures,
    );
    await assertCachedCalls(
      files,
      cases.flatMap(([from, , to]) => (to ? [call(from, to)] : [])),
      ({ graph }) => {
        for (const [i, [from, , to]] of cases.entries()) {
          if (!to) continue;
          const [, start, end] = signatures[i];
          assertCallAt(graph, fn(from), fn(to), start + ':' + end);
        }
      },
    );
  });

  it('orders saved functions against calls through private aliases in ' + file, async () => {
    const files = {
      [file]: `function first(){return 1}
function second(){return 2}
function third(){return 3}
/** @this {{run:()=>number}} */ function other(${file.endsWith('.ts') ? 'this:{run:()=>number}' : ''}){if(Math.random())this.run=third}
export function after(){const root={run:first,change(){this.run=second}};const copy=root;root.change();copy.run=third;const fn=root.run;return fn()}
export function before(){const root={run:first,change(){this.run=second}};const copy=root;root.run=third;copy.change();const fn=copy.run;return fn()}
export function saved(){const root={run:first,change(){this.run=second}};const copy=root;copy.change();const fn=root.run;copy.run=third;return fn()}
export function replaced(){const root={run:first,change(){this.run=second}};const copy=root;copy.change=other;root.change();const fn=copy.run;return fn()}
export function conditional(flag=true){const root={run:first,change(){this.run=second}};const copy=root;root.change();if(flag)copy.run=third;const fn=copy.run;return fn()}
export function bound(){const root={run:first,change(){this.run=second}};const copy=root;copy.change();root.run=third;const fn=copy.run.bind(null);return fn()}`,
    };
    // The signature remains first's even when the stored function has changed.
    // Track the two call spans independently so that a saved value cannot
    // acquire the implementation installed after its extraction.
    const rows = [
      ['after', 46, 89, 102, 143, 'third'],
      ['before', 47, 105, 118, 144, 'second'],
      ['saved', 46, 89, 102, 143, 'second'],
      ['replaced', 49, 110, 123, 149],
      ['conditional', 61, 104, 117, 166],
      ['bound', 46, 89, 102, 154, 'third'],
    ] as const;
    const calls: [string, string, string][] = [];
    const signatures = rows.flatMap(([name, col, start, end, saved, to], i) => {
      const line = 5 + i;
      const caller = file + '#' + line + ':7';
      const method =
        name === 'replaced'
          ? fn('other')
          : 'Method:' + file + ':' + name + '.change@' + (line - 1) + ':' + col + '#0';
      const at = (column: number) => line + ':' + column;
      calls.push([fn(name), method, at(start) + ':' + at(end)]);
      if (to) calls.push([fn(name), fn(to), at(saved) + ':' + at(saved + 4)]);
      return [
        [caller, at(start), at(end), file + '#' + at(col)],
        [caller, at(saved), at(saved + 4), file + '#1:0'],
      ];
    });
    assert.deepEqual(
      privateSignatures(files).map(({ caller, start, end, target }) => [
        caller,
        start,
        end,
        target,
      ]),
      signatures,
    );
    await assertCachedCalls(
      files,
      calls.map(([from, to]) => from + ' -> ' + to),
      ({ graph }) => {
        for (const [from, to, span] of calls) {
          assertCallAt(graph, from, to, span);
        }
      },
    );
  });

  it('tracks calls after private receiver writes in ' + file, async () => {
    const files = {
      [file]: `function first(){return 1}
function second(){return 2}
function third(){return 3}
export function plain(){const box={run:first,change(){this.run=second}};box.change();return box.run()}
export function copied(){const box={run:first,change(){this.run=second}};const copy=box;copy.change();return copy.run()}
export function base(){const box={run:first,change(){this.run=second}};const copy=box;box.change();return copy.run()}
export function reverse(){const box={run:first,change(){this.run=second}};const copy=box;copy.change();return box.run()}
export function early(){const box={run:first,change(){this.run=second}};const copy=box;const v=copy.run();copy.change();return v}
export function other(){const box={run:first,value:0,change(){this.value=1}};const copy=box;copy.change();return copy.run()}
export function replaced(){const box={run:first,change(){this.run=second}};const copy=box;copy.change();box.run=third;return copy.run()}
export function conditional(flag=true){const box={run:first,change(){this.run=second}};const copy=box;if(flag)copy.change();return box.run()}
export function shadow(){const box={run:first,change(){this.run=second}};const copy=box;copy.change();{ function second(){return 0} return box.run() }}
export function uncertain(flag=true){const box={run:first,change(){if(flag)this.run=second}};const copy=box;copy.change();return box.run()}
export function delegated(){const box={run:first,change(){this.run=second},reset(){this.change()}};const copy=box;copy.reset();return copy.run()}
export function disabled(){const box={run:first,change(){this.run=second},disable(){this.change=()=>{}}};box.disable();box.change();return box.run()}
export function accessor(){const box={run:first,change(){this.run=second},get reset(){this.run=third;return 0}};box.change();box.reset;return box.run()}
export function opaque(){const box={run:first,change(){this.run=second},reset(){const self=this;self.run=third}};box.change();box.reset();return box.run()}
export function blocked(){const box={run:first,change(){this.run=second},get reset(){this.change=()=>{};return 0}};box.reset;box.change();return box.run()}
export function delayed(){const box={run:first,async change(){this.run=second}};box.change();return box.run()}
export function dynamic(){const box={run:first,change(){this.run=second}};const method='change';box[method]();return box.run()}
export function outer(){const box={run:first,change(){this.run=second}};Object.assign(box.valueOf(),{change(){}});box.change();return box.run()}
export function inner(){const box={run:first,change(){this.run=second}};box.change();Reflect.set(box.valueOf(),'run',third);return box.run()}
export function wrapped(){const box={run:first,change(){this.run=second}};box.change();Reflect.set((box).valueOf(),'run',third);return box.run()}
export function bracket(){const box={run:first,change(){this.run=second}};box['change']();return box['run']()}
export function paren(){const box={run:first,change(){this.run=second}};(box).change();return (box).run()}
export function runtime(flag=true){const box={run:first,change(){this.run=second},keep(){}};const method=flag?'change':'keep';box[method]();return box.run()}
export function localKey(){const box={run:first,change(){this.run=second},keep(){}};const method='change';{const method='keep';box[method]()}return box.run()}`,
    };
    const sites = [
      ['plain', 92, 101, 'second'],
      ['copied', 109, 119, 'second'],
      ['base', 106, 116, 'second'],
      ['reverse', 110, 119, 'second'],
      ['early', 95, 105, 'first'],
      ['other', 113, 123, 'first'],
      ['replaced', 125, 135, 'third'],
      ['conditional', 131, 140],
      ['shadow', 139, 148, 'second'],
      ['uncertain', 129, 138],
      ['delegated', 134, 144],
      ['disabled', 139, 148],
      ['accessor', 142, 151],
      ['opaque', 145, 154, 'third'],
      ['blocked', 145, 154],
      ['delayed', 100, 109],
      ['dynamic', 117, 126, 'second'],
      ['outer', 134, 143],
      ['inner', 131, 140],
      ['wrapped', 135, 144],
      ['bracket', 97, 109, 'second'],
      ['paren', 94, 105, 'second'],
      ['runtime', 147, 156],
      ['localKey', 148, 157, 'first'],
    ] as const;
    // TypeScript preserves first's signature at every run site. Only a definite
    // assignment determines which implementation that signature invokes.
    const signature = file + '#1:0';
    const signatures = privateSignatures(files);
    // A constant key selects change, while the inner declaration selects keep.
    // The parameter-dependent choice has no single runtime implementation.
    assert.deepEqual(
      signatures
        .filter(({ start }) => start === '20:96' || start === '27:127')
        .map(({ caller, start, end, target }) => [caller, start, end, target]),
      [
        [file + '#20:7', '20:96', '20:109', file + '#20:47'],
        [file + '#27:7', '27:127', '27:140', file + '#27:74'],
      ],
    );
    assert.deepEqual(
      signatures
        .filter(({ target }) => target === signature)
        .map(({ caller, start, end }) => [caller, start, end]),
      sites.map(([, from, to], i) => [
        file + '#' + (i + 4) + ':7',
        i + 4 + ':' + from,
        i + 4 + ':' + to,
      ]),
    );

    const pairs: [string, string, string][] = [];
    sites.forEach(([owner, start, end, target], i) => {
      const line = i + 4;
      if (target) pairs.push([fn(owner), fn(target), line + ':' + start + ':' + line + ':' + end]);
    });
    const method = (name: string) => 'Method:' + file + ':' + name;
    for (const [line, column, start, end] of [
      [4, 45, 72, 84],
      [5, 46, 88, 101],
      [6, 44, 86, 98],
      [7, 47, 89, 102],
      [9, 53, 92, 105],
      [10, 48, 90, 103],
      [11, 60, 110, 123],
      [12, 46, 88, 101],
      [13, 58, 108, 121],
      [16, 48, 112, 124],
      [17, 46, 113, 125],
      [19, 47, 80, 92],
      [20, 47, 96, 109],
      [22, 45, 72, 84],
      [23, 47, 74, 86],
      [24, 47, 74, 89],
      [25, 45, 72, 86],
    ] as const) {
      const owner = sites[line - 4][0];
      pairs.push([
        fn(owner),
        method(owner + '.change@' + (line - 1) + ':' + column + '#0'),
        line + ':' + start + ':' + line + ':' + end,
      ]);
    }
    pairs.push([fn('disabled'), method('disabled.disable@14:74#0'), '15:105:15:118']);
    pairs.push([fn('opaque'), method('opaque.reset@16:72#0'), '17:126:17:137']);
    pairs.push([fn('localKey'), method('localKey.keep@26:74#0'), '27:127:27:140']);
    pairs.push([fn('delegated'), method('delegated.reset@13:75#0'), '14:114:14:126']);
    pairs.push([
      method('delegated.reset@13:75#0'),
      method('delegated.change@13:49#0'),
      '14:83:14:96',
    ]);
    await assertCachedCalls(
      files,
      pairs.map(([caller, target]) => caller + ' -> ' + target),
      ({ graph }) => {
        for (const [caller, target, span] of pairs) {
          assertCallAt(graph, caller, target, span);
        }
      },
    );
  });

  it('keeps known computed method calls separate from unresolved keys in ' + file, async () => {
    const files = {
      [file]: `const key = "dynamic";
const grouped = { [(key)](){return 1}, fallback(){return 4} };
export function alias(){return grouped[(key)]()}
export function named(){return grouped.dynamic()}
export function shadow(){const key="fallback";return grouped[key]()}
export function local(){const key="run";const x={ [key](){return 5} };return x[key]()}
export function decoy(){const dynamic=()=>3;return dynamic()}
export function runtime(key="go",call="other"){const x={ [key](){return 0} };return x[call]()}
export function indirect(condition=false){const candidate=condition?"dynamic":"fallback";return grouped[candidate]()}
export function changed(){
  const key = "active";
  const box = { active(){return 1}, replace(){ this.active = () => 3 } };
  const name = "replace";
  box[name]();
  return box[key]();
}`,
    };
    // The compiler selects the outer method twice and the shadowing key once.
    const selected = privateSignatures(files).filter(
      ({ start }) => start === '3:31' || start === '4:31' || start === '5:53' || start === '6:77',
    );
    assert.deepEqual(
      selected.map(({ start, end, target }) => [start, end, target]),
      [
        ['3:31', '3:47', file + '#2:18'],
        ['4:31', '4:48', file + '#2:18'],
        ['5:53', '5:67', file + '#2:39'],
        ['6:77', '6:85', file + '#6:50'],
      ],
    );

    // Neither an unknown key nor a replaced method proves an original target.
    const method = (name: string) => 'Method:' + file + ':' + name;
    const sites = [
      ['alias', method('grouped.dynamic#0'), '3:31:3:47'],
      ['named', method('grouped.dynamic#0'), '4:31:4:48'],
      ['shadow', method('grouped.fallback#0'), '5:53:5:67'],
      ['local', method('local.run@5:50#0'), '6:77:6:85'],
      ['decoy', fn('decoy.dynamic@6:24'), '7:51:7:60'],
      ['changed', method('changed.replace@11:36#0'), '14:2:14:13'],
    ] as const;
    await assertCachedCalls(
      files,
      sites.map(([caller, target]) => fn(caller) + ' -> ' + target),
      ({ graph }) => {
        for (const [caller, target, span] of sites) {
          assertCallAt(graph, fn(caller), target, span);
        }
      },
    );
  });

  it('keeps unused named writers separate from called declarations in ' + file, async () => {
    const type = file.endsWith('.ts') ? ': {cb?:()=>number}' : '';
    await assertCachedCalls(
      {
        [file]: `function first(){ return 1; }
function second(){ return 2; }
export function untouched(){
  const obj = { cb: first };
  const copy = obj;
  function set(){ obj.cb = second; }
  return copy.cb();
}
export function hoisted(){
  const obj${type} = {};
  set();
  function set(){ obj.cb = second; }
  return obj.cb?.();
}
export function shadow(){
  const obj = { cb: first };
  function set(){ obj.cb = second; }
  { const set = () => {}; set(); }
  return obj.cb();
}
export function passed(){
  const obj${type} = {};
  function set(){ obj.cb = second; }
  const alias = set;
  alias();
  return obj.cb?.();
}`,
      },
      [
        fn('untouched') + ' -> Property:' + file + ':untouched.cb@3:16',
        call('untouched', 'first'),
        call('hoisted', 'hoisted.set@11:2'),
        call('hoisted', 'second'),
        call('shadow', 'shadow.set@17:4'),
        fn('shadow') + ' -> Property:' + file + ':shadow.cb@15:16',
        call('shadow', 'first'),
        call('passed', 'passed.set@22:2'),
        call('passed', 'second'),
      ],
      ({ graph }) => {
        assertCallAt(graph, fn('untouched'), 'Property:' + file + ':untouched.cb@3:16', '7:9:7:18');
        assertCallAt(graph, fn('shadow'), 'Property:' + file + ':shadow.cb@15:16', '19:9:19:17');
        assert.ok(
          graph.getRelationship(
            'rel:USES:' + fn('untouched.set@5:2') + '->' + fn('second') + ':6:27:6:33',
          ),
        );
      },
    );
  });

  it('keeps unreferenced setters from publishing writes in ' + file, async () => {
    const receiver = file.endsWith('.ts') ? ': {cb?:()=>void}' : '';
    const callback = file.endsWith('.ts') ? ':()=>void' : '';
    const parameter = file.endsWith('.ts') ? 'parameter.ts' : 'parameter.js';
    await assertCachedCalls(
      {
        [file]: `function first() {}
function next() {}
export function uncalled() {
  const obj${receiver} = {};
  { const guard = 1; const set = () => { (obj).cb = next; }; }
  obj.cb?.();
}
export function original() {
  const obj = {cb:first};
  const set = () => { obj.cb = next; };
  obj.cb();
}
export function invoked() {
  const obj${receiver} = {};
  const set = () => { obj.cb = next; };
  set();
  obj.cb?.();
}
export function shadow() {
  const obj${receiver} = {};
  const set = () => { obj.cb = next; };
  { const set = () => {}; set(); }
  obj.cb?.();
}
function invoke(fn${callback}) { fn(); }
export function passed() {
  const obj${receiver} = {};
  const set = () => { obj.cb = next; };
  invoke(set);
  obj.cb?.();
}
export function earlier() {
  const obj${receiver} = {};
  function call() { set(); }
  const set = () => { obj.cb = next; };
  call();
  obj.cb?.();
}
export function inner() {
  const obj${receiver} = {};
  const set = () => { obj.cb = next; obj.cb(); };
}`,
        [parameter]: `function only() {}
export function unused(obj${receiver}) {
  const set = () => { obj.cb = only; };
  obj.cb?.();
}`,
      },
      [
        fn('original') + ' -> Property:' + file + ':original.cb@8:15',
        call('original', 'first'),
        call('invoked', 'invoked.set@14:2'),
        call('invoked', 'next'),
        call('shadow', 'shadow.set@21:4'),
        call('passed', 'invoke'),
        call('invoke', 'passed.set@27:2'),
        call('passed', 'next'),
        call('earlier', 'earlier.call@33:2'),
        call('earlier.call@33:2', 'earlier.set@34:2'),
        call('earlier', 'next'),
        call('inner.set@40:2', 'next'),
      ],
      ({ graph }) => {
        assertCallAt(graph, fn('original'), 'Property:' + file + ':original.cb@8:15', '11:2:11:10');
        const uses = Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id);
        assert.ok(
          uses.includes(
            'rel:USES:Function:' +
              parameter +
              ':unused.set@2:2->Function:' +
              parameter +
              ':only:3:31:3:35',
          ),
        );
        assert.ok(
          uses.includes('rel:USES:' + fn('uncalled.set@4:21') + '->' + fn('next') + ':5:52:5:56'),
        );
      },
    );
  });

  it('activates a replacement literal after its last initializer in ' + file, async () => {
    const typed = file.endsWith('.ts');
    const optional = typed ? ': { cb?: () => number }' : '';
    const added = typed ? ': { run?: () => number }' : '';
    const other = typed ? ': { cb: () => number }' : '';
    await assertCachedCalls(
      {
        [file]: `function first() { return 1; }
function next() { return 2; }
function decoy() { return 3; }
export const exposed = { run: decoy };
export function replace() {
  let obj = { cb: first, done: 0 };
  obj = { cb: next, done: obj.cb() };
  obj.cb();
}
export function stale() {
  let obj${optional} = { cb: first };
  obj = {};
  obj.cb?.();
}
export function fresh() {
  let obj${added} = {};
  obj = { run: first };
  obj.run?.();
}
export function repeated() {
  let obj = { cb: first };
  { const guard = 1; obj = { cb: next }; }
  obj.cb();
  obj = { cb: first };
  obj.cb();
}
function supply() { let obj = { invoke: first }; return obj; }
export function consume() { const obj = supply(); obj.invoke(); }`,
        [typed ? 'other.ts' : 'other.js']: `export function outside(obj${other}) { obj.cb(); }`,
      },
      [
        call('replace', 'first'),
        call('replace', 'next'),
        call('fresh', 'first'),
        call('repeated', 'next'),
        call('repeated', 'first'),
        call('consume', 'supply'),
        call('consume', 'first'),
      ],
      ({ graph }) => {
        const ids = new Set(Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id));
        const check = (from: string, to: string, range: string) =>
          assert.ok(ids.has('rel:CALLS:' + fn(from) + '->' + fn(to) + ':' + range));
        check('replace', 'first', '7:26:7:34');
        check('replace', 'next', '8:2:8:10');
        check('repeated', 'next', '23:2:23:10');
        check('repeated', 'first', '25:2:25:10');
        const uses = Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id);
        assert.ok(uses.includes('rel:USES:' + fn('replace') + '->' + fn('next') + ':7:14:7:18'));
      },
    );
  });
}
