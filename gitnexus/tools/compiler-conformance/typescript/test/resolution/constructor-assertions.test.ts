import assert from 'node:assert/strict';
import { compilerReport } from '../../compiler-report.mjs';
import { javascriptReport } from '../../../javascript/compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { it } from '../../../support/fixtures.js';

it.each(['ts', 'tsx'])('keeps asserted and constructed owners distinct in app.%s', async (ext) => {
  const app = 'app.' + ext;
  const cases = [
    ['grouped', 'new User() as (Repo)'],
    ['stacked', '(new User() as unknown as (/* type */ (Repo)))!'],
    ['nullable', 'new User() as unknown as Repo | undefined'],
    ['nested', '(new User() as (null | (Repo)))'],
    ['generic', 'new User() as (Readonly<Repo>)'],
    ['intersection', 'new User() as Repo & {}'],
    ['declared', 'new User() as User', ': (Repo)'],
    ['annotated', 'new User() as (User)', ': Repo'],
  ];
  // In TSX, an angle bracket starts a JSX element.
  if (ext === 'ts')
    cases.push(['angle', '<Repo>new User()'], ['doubleAngle', '<Repo><unknown>new User()']);
  const calls = cases.map(
    ([name, value, type = '']) => `function ${name}() { const x${type} = ${value}; x?.save(); }`,
  );
  const constructed = (name: string) => `Function:${app}:${name} -> Class:user.ts:User`;
  await assertCachedCalls(
    {
      'user.ts': 'export class User { save() { return 1; } }',
      'repo.ts': `export class Repo { save() { return 2; } }
export class Remote { save() { return 3; } }`,
      [app]: `import { User } from './user.js';
import { Repo } from './repo.js';
import * as models from './repo.js';
class Remote { save() { return 4; } }
${calls.join('\n')}
function opaque() { const x = (new User() as any); x.save(); }
function qualified() { const x = new User() as (models.Remote | null); x?.save(); }
function ambiguous() { const x = new User() as User | Repo; x.save(); }
function ambiguousQualified() { const x = new User() as User | models.Remote; x.save(); }`,
    },
    [
      ...cases.flatMap(([name]) => [
        constructed(name),
        `Function:${app}:${name} -> Method:repo.ts:Repo.save#0`,
      ]),
      constructed('opaque'),
      `Function:${app}:opaque -> Method:user.ts:User.save#0`,
      constructed('qualified'),
      `Function:${app}:qualified -> Method:repo.ts:Remote.save#0`,
      // A cross-file union has no provable declaration order.
      constructed('ambiguous'),
      constructed('ambiguousQualified'),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) compilerReport(repoPath);
    },
  );
});

it.each(['ts', 'js'])(
  'keeps keyword imports and qualified constructor values distinct in app.%s',
  async (ext) => {
    const app = 'app.' + ext;
    const lib = 'lib.' + ext;
    const files = {
      [lib]: `export class Driver { read() { return 1; } }
export class Device { read() { return 2; } }
export { Driver as any, Device as unknown };`,
      [app]: `import { Driver as unknown, Device as any, Driver as object, Device as never } from './lib.js';
import * as api from './lib.js';
export function first() { const value = new unknown(); return value.read(); }
export function second() { const value = new any(); return value.read(); }
export function third() { const value = new object(); return value.read(); }
export function fourth() { const value = new never(); return value.read(); }
export function qualified() { const value = new api.unknown(); return value.read(); }
export function other() { const value = new api.any(); return value.read(); }
export function shadow() { class Local { read() { return 3; } } const unknown = Local; const value = new unknown(); return value.read(); }`,
    };
    const pair = (caller: string, owner: string, file = lib) => [
      `Function:${app}:${caller} -> Class:${file}:${owner}`,
      `Function:${app}:${caller} -> Method:${file}:${owner}.read#0`,
    ];
    await assertCachedCalls(
      files,
      [
        ...pair('first', 'Driver'),
        ...pair('second', 'Device'),
        ...pair('third', 'Driver'),
        ...pair('fourth', 'Device'),
        ...pair('qualified', 'Device'),
        ...pair('other', 'Driver'),
        ...pair('shadow', 'Local', app),
      ],
      ({ repoPath, usedWorkerPool }) => {
        if (usedWorkerPool) return;
        const rows = [1, 2, 1, 2, 2, 1];
        if (ext === 'js') {
          const report = javascriptReport({
            root: repoPath,
            files: Object.keys(files),
            names: new Set(['read']),
          });
          assert.deepEqual(report.diagnostics, []);
          assert.deepEqual(
            report.publishedCalls.map(({ target }) => target),
            [...rows.map((row) => lib + '#' + row + ':22'), app + '#9:41'],
          );
          return;
        }
        assert.deepEqual(
          compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
          [
            ...rows.flatMap((row) => [lib + '#' + row + ':7', lib + '#' + row + ':22']),
            app + '#9:27',
            app + '#9:41',
          ],
        );
      },
    );
  },
);

it.each(['ts', 'js'])(
  'keeps lexical undefined constructors and their saved receivers in app.%s',
  async (ext) => {
    const app = 'app.' + ext;
    const ns = 'ns.' + ext;
    const lib = 'lib.' + ext;
    const files = {
      [lib]: `export class Driver { read() { return 1; } }
export class Decoy { read() { return 2; } }`,
      [app]:
        `import { Driver as undefined } from './lib.js';
export function saved() { const x = new undefined(); return x.read(); }
export function direct() { return new undefined().read(); }
export function local() { class Local { read() { return 3; } } const undefined = Local; const x = new undefined(); return x.read(); }
export function assign() { let x; x = new undefined(); return x.read(); }
export class Store {
  value = new undefined();
  #other = new undefined();
  run() { return this.value.read(); }
  extra() { return this.#other.read(); }
}
export function named() { const x = new (undefined)(); return x.read(); }` +
        (ext === 'ts'
          ? `
export class Assigned {
  value;
  constructor() { this.value = new undefined(); }
  run() { return this.value.read(); }
}
export function nonnull() { const x = new undefined()!; return x.read(); }
export function grouped() { const x = (new undefined()); return x.read(); }
export function against() { const x = new undefined() satisfies object; return x.read(); }
export function asserted() { const x = new undefined() as unknown as import('./lib.js').Decoy; return x.read(); }`
          : ''),
      [ns]: `import * as undefined from './lib.js';
export function groupedName() { const x = new (undefined.Driver)(); return x.read(); }
export function direct() { return new undefined.Driver().read(); }
export function groupedImmediate() { return new (undefined.Driver)().read(); }
export function subscript() { return new undefined['Driver']().read(); }
export function subscriptValue() { const x = new undefined['Driver'](); return x.read(); }`,
    };
    const driver = 'Class:' + lib + ':Driver';
    const read = 'Method:' + lib + ':Driver.read#0';
    const pair = (file: string, caller: string, method = read) => [
      `Function:${file}:${caller} -> ${driver}`,
      `Function:${file}:${caller} -> ${method}`,
    ];
    const calls = [
      ...['saved', 'direct', 'assign', 'named'].flatMap((name) => pair(app, name)),
      ...['groupedName', 'direct', 'groupedImmediate', 'subscript', 'subscriptValue'].flatMap(
        (name) => pair(ns, name),
      ),
      `Function:${app}:local -> Class:${app}:Local`,
      `Function:${app}:local -> Method:${app}:Local.read#0`,
      `Class:${app}:Store -> ${driver}`,
      `Method:${app}:Store.run#0 -> ${read}`,
      `Method:${app}:Store.extra#0 -> ${read}`,
    ];
    if (ext === 'ts')
      calls.push(
        `Method:${app}:Assigned.constructor#0 -> ${driver}`,
        `Method:${app}:Assigned.run#0 -> ${read}`,
        ...['nonnull', 'grouped', 'against'].flatMap((name) => pair(app, name)),
        ...pair(app, 'asserted', 'Method:lib.ts:Decoy.read#0'),
      );
    await assertCachedCalls(files, calls, ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) return;
      if (ext === 'ts') {
        const sites = compilerReport(repoPath).CALLS.sites;
        assert.deepEqual(
          sites.map(({ target }) => target).sort(),
          [
            'app.ts#4:26',
            'app.ts#4:40',
            ...Array(16).fill('lib.ts#1:7'),
            ...Array(15).fill('lib.ts#1:22'),
            'lib.ts#2:21',
          ].sort(),
        );
        return;
      }
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set(['read']),
      });
      assert.deepEqual(report.diagnostics, []);
      assert.deepEqual(
        report.publishedCalls.map(({ target }) => target).sort(),
        ['app.js#4:40', ...Array(11).fill('lib.js#1:22')].sort(),
      );
    });
  },
);

it('rejects unbound, shadowed and type-only undefined constructors', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Driver { read(){ return 1; } }`,
      'app.ts': `import { Driver as undefined } from './lib.js';
export function invalid(undefined: number) { const x = new undefined(); return x.read(); }
export function disabled(undefined: object) { return new undefined().read(); }`,
      'bad.ts': `export function absent() { const value = new undefined(); return value.read(); }
export function absentDirect() { return new undefined().read(); }`,
      'type.ts': `import type { Driver as undefined } from './lib.js';
export function erased() { const value = new undefined(); return value.read(); }
export function erasedDirect() { return new undefined().read(); }`,
    },
    [],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) return;
      compilerReport(repoPath, [
        'app.ts:2:59 TS2351',
        'app.ts:3:57 TS2351',
        'bad.ts:1:45 TS18050',
        'bad.ts:2:44 TS18050',
        'type.ts:2:45 TS1361',
        'type.ts:3:44 TS1361',
      ]);
    },
  );
});

it('rejects shadowed keyword imports and unbound constructors', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Driver { read(){ return 1; } }
export class Device { read(){ return 2; } }`,
      'app.ts': `import { Driver as unknown, Device as any, Driver as object } from './lib.js';
export function shadow(unknown: object){ const x = new unknown(); return x.read(); }
export function wrong(any: string){ const x = new any(); return x.read(); }
export function wrongObject(object: number){ const x = new object(); return x.read(); }
export function opaque(x:unknown){ return x.read(); }
export function definitelyUnknown(x: object){return x.read(); }`,
      'bad.ts': `export function missing(){ const x=new unknown();return x.read(); }
export function missingAny(){const x = new any(); return x.read(); }
export function missingObj(){const x=new object(); return x.read(); }`,
    },
    [],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) return;
      compilerReport(repoPath, [
        'app.ts:2:55 TS2351',
        'app.ts:3:50 TS2351',
        'app.ts:4:59 TS2351',
        'app.ts:5:42 TS18046',
        'app.ts:6:54 TS2339',
        'bad.ts:1:39 TS2693',
        'bad.ts:2:43 TS2693',
        'bad.ts:3:41 TS2552',
      ]);
    },
  );
});

it('keeps Array.find separate from the asserted element and Readonly value methods', async () => {
  const containers = [
    ['direct', 'Array<Repo>'],
    ['grouped', '(Array<Repo>)'],
    ['readonlyArray', 'ReadonlyArray<Repo>'],
    ['suffix', 'Repo[]'],
    ['nullable', '(Repo[] | undefined)'],
  ];
  const uses = containers.map(
    ([name, type]) =>
      `function ${name}() { const x = new User() as unknown as ${type}; x?.find(() => true); }`,
  );
  const constructed = (name: string) => `Function:app.ts:${name} -> Class:app.ts:User`;
  await assertCachedCalls(
    {
      'app.ts': `class User { find(ok: () => boolean) { return 1; } }
class Repo { find(ok: () => boolean) { return 2; } }
${uses.join('\n')}
function annotated() { const x: Array<Repo> = new User() as any; x.find(() => true); }
function element() { const x = new User() as unknown as (Array<Repo>); x[0].find(() => true); }
function indexed() { const x = new User() as unknown as (Repo[]); x[0].find(() => true); }
function mapped() { const x = new User() as (Readonly<Repo>); x.find(() => true); }`,
    },
    [
      ...containers.map(([name]) => constructed(name)),
      constructed('annotated'),
      ...['element', 'indexed', 'mapped'].flatMap((name) => [
        constructed(name),
        `Function:app.ts:${name} -> Method:app.ts:Repo.find#1`,
      ]),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) compilerReport(repoPath);
    },
  );
});

it.each(['ts', 'tsx'])(
  'preserves inline import assertions on constructed receivers in app.%s',
  async (ext) => {
    const app = 'app.' + ext;
    const device = ['lib.ts:Device', 'lib.ts#2:22'];
    const local = [app + ':Local', app + '#3:14'];
    const targets = [
      ['simple', ...device],
      ['grouped', ...device],
      ['stacked', ...device],
      ['asserted', ...device],
      ...(ext === 'ts' ? [['prefix', ...device]] : []),
      ['nullable', ...device],
      ['intersection', ...device],
      ['qualified', 'lib.ts:devices.Device', 'lib.ts#4:49'],
      ['declared', ...local],
      ['annotated', ...device],
      ['same', ...device],
      ['opposite', ...local],
      ['applied', 'lib.ts:Box', 'lib.ts#3:79'],
      ['alias', ...device],
    ];
    await assertCachedCalls(
      {
        'lib.ts': `export class Driver { read() { return 1; } }
export class Device { read() { return 2; } }
export class Box<T> { constructor(private x: T) {} get(): T { return this.x; } read() { return 3; } }
export namespace devices { export class Device { read() { return 4; } } }
export { Device as object };`,
        [app]: `import { Driver as unknown } from './lib.js';
class Device { read() { return 5; } }
class Local { read() { return 6; } }
export function simple() { const x = new unknown() as import('./lib.js').Device; return x.read(); }
export function grouped() { const x = (new unknown() as import('./lib.js').Device); return x.read(); }
export function stacked() { const x = new unknown() as unknown as import('./lib.js').Device; return x.read(); }
export function asserted() { const x = (new unknown() as unknown as import('./lib.js').Device)!; return x.read(); }
${ext === 'ts' ? "export function prefix() { const x = <import('./lib.js').Device>new unknown(); return x.read(); }" : ''}
export function nullable() { const x = new unknown() as import('./lib.js').Device | undefined; return x?.read(); }
export function intersection() { const x = new unknown() as import('./lib.js').Device & {}; return x.read(); }
export function qualified() { const x = new unknown() as import('./lib.js').devices.Device; return x.read(); }
export function declared() { const x: Local = new unknown() as import('./lib.js').Device; return x.read(); }
export function annotated() { const x: import('./lib.js').Device = new unknown() as Local; return x.read(); }
export function same() { const x: import('./lib.js').Device = new unknown(); return x.read(); }
export function opposite() { const x = new unknown() as Local; return x.read(); }
export function applied() { const x = new unknown() as unknown as import('./lib.js').Box<Local>; return x.read(); }
export function alias() { const x = new unknown() as import('./lib.js').object; return x.read(); }`,
      },
      targets.flatMap(([caller, owner]) => [
        `Function:${app}:${caller} -> Class:lib.ts:Driver`,
        `Function:${app}:${caller} -> Method:${owner}.read#0`,
      ]),
      ({ repoPath, usedWorkerPool }) => {
        if (usedWorkerPool) return;
        assert.deepEqual(
          compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
          targets.flatMap(([, , target]) => ['lib.ts#1:7', target]),
        );
      },
    );
  },
);

it('blocks constructor methods behind missing or invalid inline imports', async () => {
  await assertCachedCalls(
    {
      'lib.ts': 'export class Driver { read() { return 1; } }',
      'app.ts': `import { Driver as unknown } from './lib.js';
class Device { read() { return 5; } }
class Local { read() { return 6; } }
export function missing() { const x = new unknown() as import('./bad.js').Device; return x.read(); }
export function noexport() { const x = new unknown() as import('./lib.js').Wrong; return x.read(); }
export function dynamic() { const x = new unknown() as import(path).Device; return x.read(); }
export function ambient() { const x = new unknown() as import("external").Device; return x.read(); }
class Wrong { read() { return 8; } }`,
    },
    ['missing', 'noexport', 'dynamic', 'ambient'].map(
      (name) => `Function:app.ts:${name} -> Class:lib.ts:Driver`,
    ),
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) return;
      const report = compilerReport(repoPath, [
        'app.ts:4:62 TS2307',
        'app.ts:5:75 TS2694',
        'app.ts:6:62 TS1141',
        'app.ts:6:62 TS2304',
        'app.ts:7:62 TS2307',
      ]);
      assert.deepEqual(
        report.CALLS.sites.map(({ target }) => target),
        Array(4).fill('lib.ts#1:7'),
      );
    },
  );
});

it('keeps the immutable constructor separate from its declared instance type', async () => {
  const calls = (name: string, ...targets: string[]) =>
    targets.map((target) => 'Function:app.ts:' + name + ' -> ' + target);
  const constructed = 'Class:lib.ts:Service';
  const declaredRead = 'Method:lib.ts:Contract.read#0';
  const serviceRead = 'Method:lib.ts:Service.read#0';
  await assertCachedCalls(
    {
      'lib.ts': `export class Contract { constructor() {} read() { return 1; } }
export class Service { constructor() {} read() { return 2; } }
export class Alias { read() { return 3; } }
export class Resolver {
  own<U>(x: U): U { return x; }
  first(x: Contract): Contract;
  first(x: Service): Service;
  first(x: Contract | Service): Contract | Service { return x; }
}`,
      'app.ts': `import { Contract, Service, Resolver } from './lib.js';
import * as lib from './lib.js';
const Alias: typeof Contract = Service;
const Copy = Alias;
export function direct() { return new Alias(); }
export function saved() { const x = new Alias(); return x.read(); }
export function inline() { return new Alias().read(); }
export function forwarded(v: Resolver) { return v.own(new Alias()).read(); }
export function ranked(v: Resolver) { return v.first(new Alias()).read(); }
export function nested() { class Contract { read() {} } return new Copy().read(); }
export function untyped() { const Local = Service; return new Local().read(); }
export function qualified() { return new lib.Alias().read(); }
export function shadow(Alias: typeof Service) { return new Alias().read(); }
export function opaque(Alias: any) { return new Alias().read(); }`,
    },
    [
      ...calls('direct', constructed),
      ...calls('saved', constructed, declaredRead),
      ...calls('inline', constructed, declaredRead),
      ...calls('forwarded', constructed, 'Method:lib.ts:Resolver.own#1', declaredRead),
      ...calls('ranked', constructed, 'Method:lib.ts:Resolver.first#1', declaredRead),
      ...calls('nested', constructed, declaredRead),
      ...calls('untyped', constructed, serviceRead),
      ...calls('qualified', 'Class:lib.ts:Alias', 'Method:lib.ts:Alias.read#0'),
      ...calls('shadow', constructed, serviceRead),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      // getTypeAtLocation(new Alias()) reports Contract. The constructor
      // actually copied into Alias is Service, verified independently above.
      assert.deepEqual(selectedCallSpans(repoPath), [
        ['5:34', '5:45', 'lib.ts#1:7'],
        ['6:36', '6:47', 'lib.ts#1:7'],
        ['6:56', '6:64', 'lib.ts#1:41'],
        ['7:34', '7:52', 'lib.ts#1:41'],
        ['7:34', '7:45', 'lib.ts#1:7'],
        ['8:48', '8:73', 'lib.ts#1:41'],
        ['8:48', '8:66', 'lib.ts#5:2'],
        ['8:54', '8:65', 'lib.ts#1:7'],
        ['9:45', '9:72', 'lib.ts#1:41'],
        ['9:45', '9:65', 'lib.ts#6:2'],
        ['9:53', '9:64', 'lib.ts#1:7'],
        ['10:63', '10:80', 'lib.ts#1:41'],
        ['10:63', '10:73', 'lib.ts#1:7'],
        ['11:58', '11:76', 'lib.ts#2:40'],
        ['11:58', '11:69', 'lib.ts#2:7'],
        ['12:37', '12:59', 'lib.ts#3:21'],
        ['12:37', '12:52', 'lib.ts#3:7'],
        ['13:55', '13:73', 'lib.ts#2:40'],
        ['13:55', '13:66', 'lib.ts#2:7'],
      ]);
    },
  );
});

function selectedCallSpans(repoPath: string) {
  return compilerReport(repoPath, []).CALLS.sites.map(({ start, end, target }) => [
    start,
    end,
    target,
  ]);
}

it('keeps erased imports and applied type arguments on instances of constructor aliases', async () => {
  const read = 'Method:models.ts:Declared.read#0';
  const actual = 'Class:models.ts:Actual';
  await assertCachedCalls(
    {
      'models.ts': `export class Declared { read() { return 1; } }
export class Actual { read() { return 2; } }
export class Box<T=Actual> { get(): T { throw 1; } }
export class Factory<T=Actual> { get(): T { throw 1; } }`,
      'app.ts': `import type { Declared } from './models.js';
import type * as types from './models.js';
import { Actual, Box, Factory } from './models.js';
const Alias: typeof Declared = Actual;
const Qualified: typeof types.Declared = Actual;
const Applied: typeof Box<Declared> = Factory;
export function inline() { return new Alias().read(); }
export function saved() { const x = new Alias(); return x.read(); }
export function qualified() { return new Qualified().read(); }
export function local() { const x = new Qualified(); return x.read(); }
export function generic() { class Declared { read() { return 9; } } return new Applied().get().read(); }
export function retained() { const x = new Applied(); return x.get().read(); }
export function shadow<Alias>() { return new Alias().read(); }
export function opaque(Declared: any) { const X: typeof Declared = Actual; return new X().read(); }`,
    },
    [
      ...['inline', 'saved', 'qualified', 'local', 'shadow'].flatMap((name) => [
        `Function:app.ts:${name} -> ${actual}`,
        `Function:app.ts:${name} -> ${read}`,
      ]),
      ...['generic', 'retained'].flatMap((name) => [
        `Function:app.ts:${name} -> Class:models.ts:Factory`,
        `Function:app.ts:${name} -> Method:models.ts:Box.get#0`,
        `Function:app.ts:${name} -> ${read}`,
      ]),
      // A local value hides the erased import. Its type is unknown,
      // although X still names the immutable Actual constructor.
      `Function:app.ts:opaque -> ${actual}`,
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      assert.deepEqual(selectedCallSpans(repoPath), [
        ['7:34', '7:52', 'models.ts#1:24'],
        ['7:34', '7:45', 'models.ts#1:7'],
        ['8:36', '8:47', 'models.ts#1:7'],
        ['8:56', '8:64', 'models.ts#1:24'],
        ['9:37', '9:59', 'models.ts#1:24'],
        ['9:37', '9:52', 'models.ts#1:7'],
        ['10:36', '10:51', 'models.ts#1:7'],
        ['10:60', '10:68', 'models.ts#1:24'],
        ['11:75', '11:101', 'models.ts#1:24'],
        ['11:75', '11:94', 'models.ts#3:29'],
        ['11:75', '11:88', 'models.ts#3:7'],
        ['12:39', '12:52', 'models.ts#3:7'],
        ['12:61', '12:75', 'models.ts#1:24'],
        ['12:61', '12:68', 'models.ts#3:29'],
        ['13:41', '13:59', 'models.ts#1:24'],
        ['13:41', '13:52', 'models.ts#1:7'],
      ]);
    },
  );
});

function selectedCallTargets(repoPath: string) {
  const sites: readonly { start: string; target: string }[] = compilerReport(repoPath).CALLS.sites;
  return sites.map(({ start, target }) => [start, target]);
}

// Keep the files separate. An assignment anywhere in a file used to change
// whether the extractor considered identifier writes in every other function.
it.each(['alone', 'with an unrelated constructor'])(
  'preserves let receiver ownership %s',
  async (mode) => {
    const extra =
      mode === 'alone' ? '' : 'function unrelated() { let y: Second; y = new Second(); }';
    await assertCachedCalls(
      {
        'app.ts': `class First { save() { return 1; } }
class Second { save() { return 2; } }
function copied(a: First, b: Second) { let x = a; x.save(); x = b; x.save(); }
function conditional(a: First, b: Second, flag: boolean) { let x = a; if (flag) x = b; x.save(); }
function initialized(b: Second) { let x = new First(); x = b; x.save(); }
function evolving(a: First, b: Second) { let x; x = a; x.save(); x = b; x.save(); }
function unknown(a: any, b: any) { let x = a; x = b; x.save(); }
${extra}`,
      },
      [
        'Function:app.ts:copied -> Method:app.ts:First.save#0',
        'Function:app.ts:copied -> Method:app.ts:First.save#0',
        'Function:app.ts:conditional -> Method:app.ts:First.save#0',
        'Function:app.ts:initialized -> Class:app.ts:First',
        'Function:app.ts:initialized -> Method:app.ts:First.save#0',
        'Function:app.ts:evolving -> Method:app.ts:First.save#0',
        'Function:app.ts:evolving -> Method:app.ts:Second.save#0',
        ...(extra ? ['Function:app.ts:unrelated -> Class:app.ts:Second'] : []),
      ],
      ({ repoPath, usedWorkerPool }) => {
        if (usedWorkerPool) return;
        assert.deepEqual(selectedCallTargets(repoPath), [
          ['3:50', 'app.ts#1:14'],
          ['3:67', 'app.ts#1:14'],
          ['4:87', 'app.ts#1:14'],
          ['5:42', 'app.ts#1:0'],
          ['5:62', 'app.ts#1:14'],
          ['6:55', 'app.ts#1:14'],
          ['6:72', 'app.ts#2:15'],
          ...(extra ? [['8:42', 'app.ts#2:0']] : []),
        ]);
      },
    );
  },
);

it('narrows an inferred union at its own write and discards an erased stale receiver', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Left { left = true; save() { return 1; } }
class Right { right = true; save() { return 2; } }
function selected(a: Left | Right, b: Right) { let x = a; x.save(); x = b; x.save(); }
function constructed(a: Left | Right) { let x = a; x.save(); x = new Right(); x.save(); }
function erased(b: any) { let x = new Left() as any; x = b; x.save(); }
class Local { tag = true; toString() { return 'left'; } }
function shadow(a: Local | Error) {
  class Error { name = ''; message = ''; toString() { return 'wrong'; } }
  function nested(b: Error) { let x = a; x = b; x.toString(); }
}`,
    },
    [
      'Function:app.ts:selected -> Method:app.ts:Left.save#0',
      'Function:app.ts:selected -> Method:app.ts:Right.save#0',
      'Function:app.ts:constructed -> Method:app.ts:Left.save#0',
      'Function:app.ts:constructed -> Class:app.ts:Right',
      'Function:app.ts:constructed -> Method:app.ts:Right.save#0',
      'Function:app.ts:erased -> Class:app.ts:Left',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) return;
      assert.deepEqual(selectedCallTargets(repoPath), [
        ['3:58', 'app.ts#1:26'],
        ['3:75', 'app.ts#2:28'],
        ['4:51', 'app.ts#1:26'],
        ['4:65', 'app.ts#2:0'],
        ['4:78', 'app.ts#2:28'],
        ['5:34', 'app.ts#1:0'],
      ]);
    },
  );
});

it.each(['alone', 'with an unrelated assignment'])(
  'preserves JavaScript receiver writes %s',
  async (mode) => {
    const extra =
      mode === 'alone' ? '' : '\nfunction unrelated(){ let value; value=Math.random(); }';
    await assertCachedCalls(
      {
        'app.js': `class A { save() {} }
function direct(flag=false) { let x; x=new A(); if(flag) x=new A(); x.save(); }
function arms(flag=false) { let x; if(flag) x=new A(); else x=new A(); x.save(); }${extra}`,
      },
      ['direct', 'arms'].flatMap((name) => [
        'Function:app.js:' + name + ' -> Class:app.js:A',
        'Function:app.js:' + name + ' -> Method:app.js:A.save#0',
      ]),
      ({ graph }) => {
        const sites = Array.from(graph.iterRelationshipsByType('CALLS'))
          .filter((edge) => edge.targetId === 'Method:app.js:A.save#0')
          .map((edge) => edge.id.slice(edge.id.lastIndexOf(edge.targetId) + edge.targetId.length))
          .sort();
        assert.deepEqual(sites, [':2:68:2:76', ':3:71:3:79']);
      },
    );
  },
);

it('keeps earlier union assignments when a later write has no proven receiver', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class First { first = true; save() { return 1; } }
class Second { second = true; save() { return 2; } }
type Either = First | Second;
function makeSecond() { return new Second(); }
function alias(a: Either) { let x = a; x = new Second(); x.save(); }
function mixed(a: First | Second, b: Second) { let x = a; x = b; x.save(); x = makeSecond(); x.save(); }
function opaque(a: Either, b: Second, c: any) { let x = a; x = b; x.save(); x = c; }`,
    },
    [
      'Function:app.ts:makeSecond -> Class:app.ts:Second',
      'Function:app.ts:alias -> Class:app.ts:Second',
      'Function:app.ts:alias -> Method:app.ts:Second.save#0',
      'Function:app.ts:mixed -> Method:app.ts:Second.save#0',
      'Function:app.ts:mixed -> Function:app.ts:makeSecond',
      'Function:app.ts:mixed -> Method:app.ts:Second.save#0',
      'Function:app.ts:opaque -> Method:app.ts:Second.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) return;
      assert.deepEqual(selectedCallTargets(repoPath), [
        ['4:31', 'app.ts#2:0'],
        ['5:43', 'app.ts#2:0'],
        ['5:57', 'app.ts#2:30'],
        ['6:65', 'app.ts#2:30'],
        ['6:79', 'app.ts#4:0'],
        ['6:93', 'app.ts#2:30'],
        ['7:66', 'app.ts#2:30'],
      ]);
    },
  );
});
