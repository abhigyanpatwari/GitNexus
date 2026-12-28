/**
 * #2723 — `exports.foo = function () {}` must emit a callable `Function` node.
 *
 * CommonJS property-assignment exports are the dominant export style in
 * pre-ESM Node (Express apps, Firebase Functions). Declared functions were
 * indexed; the assignment form was not, so on a CJS codebase the graph held
 * the internals and missed the public API.
 */
import { describe, it, expect, runPipelineFromRepo } from '../../../support/fixtures.js';
import { labelsFor, parseFilesWithWorkers } from '../../../support/worker.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { bundledParseWorker as DIST_WORKER_URL } from '../../../bundled-worker.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
describe('#2723 CommonJS export assignment emits a Function node', () => {
  it('exports.foo = function () {}', async () => {
    expect(
      await labelsFor(
        'src/a.js',
        'exports.areVariablesValid = function (variables) { return !!variables; };\n',
        'areVariablesValid',
      ),
    ).toEqual(['Function']);
  });

  it('exports.foo = async function () {}', async () => {
    expect(
      await labelsFor(
        'src/b.js',
        'exports.loadUser = async function (id) { return id; };\n',
        'loadUser',
      ),
    ).toEqual(['Function']);
  });

  it('exports.foo = (a) => {}', async () => {
    expect(await labelsFor('src/c.js', 'exports.toId = (a) => a.id;\n', 'toId')).toEqual([
      'Function',
    ]);
  });

  it('module.exports.foo = function () {}', async () => {
    expect(
      await labelsFor('src/d.js', 'module.exports.render = function () { return 1; };\n', 'render'),
    ).toEqual(['Function']);
  });

  it('module.exports = { foo } re-exports the declared function only once', async () => {
    expect(
      await labelsFor(
        'src/e.js',
        'function helper() { return 1; }\nmodule.exports = { helper };\n',
        'helper',
      ),
    ).toEqual(['Function']);
  });

  it('exports.foo = function* () {}', async () => {
    expect(
      await labelsFor('src/g.js', 'exports.walk = function* () { yield 1; };\n', 'walk'),
    ).toEqual(['Function']);
  });
});

it('dispatches fresh constructions to their own installed prototype methods', async () => {
  await assertCachedCalls(
    {
      'app.js': `export function Desk() {}
Desk.prototype.install = function() { return helper(); };
export function direct() { return new Desk().install(); }
export function saved() { const desk = new Desk(); return desk.install(); }
export class Base { install() { return 0; } }
export function control() { return new Base().install(); }
export function Bench() {}
Bench.prototype.install = () => 2;
export function second() { return new Bench().install(); }
export function install() { return 3; }
export function bare() { return install(); }
function helper() { return 1; }
export function hidden(Desk) { return new Desk().install(); }
export function shadow() { class Desk { install() { return false; } } return new Desk().install(); }
export function typed() {
  /** @type {Base} */
  const desk = new Desk();
  return desk.install();
}
export function Spare() {}
Spare.prototype.idle = function() { return helper(); };`,
      'negative.js': String.raw`export function Replaced() {}
Replaced.prototype.install = function () {};
Replaced.prototype.install = function () {};
export function ambiguous() { return new Replaced().install(); }
export function Opaque() {}
Opaque.prototype.install = function () {};
Object.assign(Opaque.prototype, { install() {} });
export function detached() { return new Opaque().install(); }
export function Desk() {}
Desk.prototype.install = function () {};
export function changed() { const saved = new Desk(); saved.install = () => 0; return saved.install(); }
export function Dynamic() {}
Dynamic.prototype.install = function () {};
export function compute(key) { return new Dynamic()[key](); }
export function Escaped() {}
Escaped.prototype.install = function () {};
Escaped.prototype.in\u0073tall = () => 0;
export function duplicate() { return new Escaped().install(); }
export function Exposed() {}
Exposed.prototype.install = function () {};
Object.assign(Object.getPrototypeOf(new Exposed()), { install() {} });
export function exposed() { return new Exposed().install(); }`,
      'ev.js': `export function Desk() {}
Desk.prototype.install = function () {};
export function ev(source) { eval(source); return new Desk().install(); }`,
    },
    [
      'File:negative.js -> Function:negative.js:Exposed',
      'Function:app.js:bare -> Function:app.js:install',
      'Function:app.js:control -> Class:app.js:Base',
      'Function:app.js:control -> Method:app.js:Base.install#0',
      'Function:app.js:direct -> Function:app.js:Desk',
      'Function:app.js:direct -> Method:app.js:Desk.install',
      'Function:app.js:saved -> Function:app.js:Desk',
      'Function:app.js:saved -> Method:app.js:Desk.install',
      'Function:app.js:second -> Function:app.js:Bench',
      'Function:app.js:second -> Method:app.js:Bench.install',
      'Function:app.js:shadow -> Class:app.js:Desk',
      'Function:app.js:shadow -> Method:app.js:Desk.install#0',
      'Function:app.js:typed -> Function:app.js:Desk',
      'Function:app.js:typed -> Method:app.js:Base.install#0',
      'Function:ev.js:ev -> Function:ev.js:Desk',
      'Function:negative.js:ambiguous -> Function:negative.js:Replaced',
      'Function:negative.js:changed -> Function:negative.js:Desk',
      'Function:negative.js:compute -> Function:negative.js:Dynamic',
      'Function:negative.js:detached -> Function:negative.js:Opaque',
      'Function:negative.js:duplicate -> Function:negative.js:Escaped',
      'Function:negative.js:exposed -> Function:negative.js:Exposed',
      'Method:app.js:Desk.install -> Function:app.js:helper',
      'Method:app.js:Spare.idle -> Function:app.js:helper',
    ],
  );
});

it('withholds replaced prototype targets across imports and keeps untouched keys', async () => {
  await assertCachedCalls(
    {
      'constructors.js': `export function Desk() {}
Desk.prototype.install = function() { return 1; };
Desk.prototype.other = function() { return 2; };
export function call() { return new Desk().install(); }
export function stable() { return new Desk().other(); }
export function Bag() {}
Bag.prototype.install = function() {};
export function saved() { const bag = new Bag(); return bag.install(); }
export function Tray() {}
Tray.prototype.install = function() {};
export function replaced() { return new Tray().install(); }
export function Panel() {}
Panel.prototype.install = function() {};
export function escaped() { return new Panel().install(); }
export function Frame() {}
Frame.prototype.install = function() {};
export function dynamic() { return new Frame().install(); }
export function Board() {}
Board.prototype.install = function() {};
export function removed() { return new Board().install(); }`,
      'changes.js': `import { Desk as Table, Tray, Panel, Frame, Board } from './constructors.js';
import * as local from './constructors.js';
const Alias = Table;
Alias.prototype.install = function() {};
local.Bag.prototype['install'] = function() {};
Tray.prototype = { install() {} };
Object.assign(Panel.prototype, { install() {} });
const key = 'install';
Frame.prototype[key] = function() {};
delete Board.prototype.install;`,
    },
    [
      'Function:constructors.js:call -> Function:constructors.js:Desk',
      'Function:constructors.js:stable -> Function:constructors.js:Desk',
      'Function:constructors.js:stable -> Method:constructors.js:Desk.other',
      'Function:constructors.js:saved -> Function:constructors.js:Bag',
      'Function:constructors.js:replaced -> Function:constructors.js:Tray',
      'Function:constructors.js:escaped -> Function:constructors.js:Panel',
      'Function:constructors.js:dynamic -> Function:constructors.js:Frame',
      'Function:constructors.js:removed -> Function:constructors.js:Board',
    ],
  );
});

describe('#2723 follow-up: callable member assignments', () => {
  const nodesFor = async (
    path: string,
    content: string,
  ): Promise<{ labels: string[]; ids: string[]; owners: string[] }> => {
    const { graph } = await parseFilesWithWorkers([{ path, content }]);
    return {
      labels: graph.nodes.map((n) => n.label).sort(),
      ids: graph.nodes.map((n) => n.id).sort(),
      owners: graph.relationships
        .filter((r) => r.type === 'HAS_METHOD')
        .map((r) => `${r.sourceId} -> ${r.targetId}`)
        .sort(),
    };
  };

  it('Foo.prototype.bar = fn is a Method owned by the constructor', async () => {
    const { ids, owners } = await nodesFor(
      'src/proto.js',
      'function Foo() {}\nFoo.prototype.bar = function (v) { return v; };\n',
    );
    expect(ids).toContain('Method:src/proto.js:Foo.bar');
    expect(owners).toEqual(['Function:src/proto.js:Foo -> Method:src/proto.js:Foo.bar']);
  });

  it('a class owner gets a Class-sourced owner edge', async () => {
    const { owners } = await nodesFor(
      'src/protocls.js',
      'class Ctl {}\nCtl.prototype.run = function () { return 1; };\n',
    );
    expect(owners).toEqual(['Class:src/protocls.js:Ctl -> Method:src/protocls.js:Ctl.run']);
  });

  // Two constructors defining the same member name must stay distinct nodes;
  // an unqualified `Method:<file>:bar` would collapse them into one.
  it('same-named prototype members on different owners do not collide', async () => {
    const { ids } = await nodesFor(
      'src/two.js',
      'function Foo() {}\nFoo.prototype.bar = function () { return 1; };\n' +
        'function Baz() {}\nBaz.prototype.bar = function () { return 2; };\n',
    );
    expect(ids).toContain('Method:src/two.js:Foo.bar');
    expect(ids).toContain('Method:src/two.js:Baz.bar');
  });

  // An owner the file does not declare cannot be resolved to a node, so no
  // owner edge is claimed rather than one pointing at a fabricated node.
  it('an undeclared prototype owner claims no owner edge', async () => {
    const { owners } = await nodesFor(
      'src/ext.js',
      'External.prototype.skipped = function () { return 1; };\n',
    );
    expect(owners).toEqual([]);
  });

  it('this.handler = fn in a constructor is a Method owned by it', async () => {
    const { owners } = await nodesFor(
      'src/this.js',
      'function Widget() {\n  this.handler = function (v) { return v; };\n}\n',
    );
    expect(owners).toHaveLength(1);
    expect(owners[0]).toMatch(/^Function:src\/this\.js:Widget -> Method:src\/this\.js:Widget\./);
  });

  it('this.cb = fn in a class constructor is owned by the class', async () => {
    const { owners } = await nodesFor(
      'src/thiscls.js',
      'class Klass {\n  constructor() { this.cb = function () { return 1; }; }\n}\n',
    );
    // The class owns its `constructor` AND the `cb` member assigned inside it.
    const cbOwners = owners.filter((o) => o.includes('.cb'));
    expect(cbOwners).toHaveLength(1);
    expect(cbOwners[0]).toMatch(/^Class:src\/thiscls\.js:Klass -> Method:src\/thiscls\.js:Klass\./);
  });

  // The scope declaration for a shadowed CJS export is suppressed, so its graph
  // node would be unreachable. With a `class` of the same name the labels
  // differ, so it does not even collapse — it lingers as an orphan.
  // The member-assignment rule matches ANY identifier receiver so an exports
  // alias can be recognised; everything else must be pruned emit-side. Without
  // that, every `obj.handler = fn` would emit a top-level `Function`.
  // `module.exports = fn` — the whole module is the callable, so there is no
  // property to name it after. Anonymous forms take the file-derived name
  // (`deriveDefaultExportHocName`), the convention already used for anonymous
  // default exports; a named function expression keeps its own name.
  it('module.exports = function () {} is named after the file', async () => {
    const { ids } = await nodesFor(
      'src/cjsdef.js',
      'module.exports = function (v) { return v; };\n',
    );
    expect(ids).toContain('Function:src/cjsdef.js:cjsdef');
  });

  it('module.exports = (v) => v is named after the file', async () => {
    const { ids } = await nodesFor('src/cjsarrow.js', 'module.exports = (v) => v;\n');
    expect(ids).toContain('Function:src/cjsarrow.js:cjsarrow');
  });

  // The member-assignment rule captures the LEFT property as the name, which
  // for this shape is the literal `exports`. That must not survive.
  it('a named module.exports function keeps its own name and emits no `exports` node', async () => {
    const { ids } = await nodesFor(
      'src/cjsnamed.js',
      'module.exports = function namedFn(v) { return v; };\n',
    );
    expect(ids).toContain('Function:src/cjsnamed.js:namedFn');
    expect(ids).not.toContain('Function:src/cjsnamed.js:exports');
  });

  // Reassigning `exports` does NOT export in CommonJS — it only breaks the
  // alias to `module.exports` — so indexing it would invent an export.
  // Paired with a positive control in the SAME fixture. Without it this test
  // passes trivially: no JS/TS query matches a bare-identifier LHS at all, so
  // an empty graph — from a parse failure or an unrelated guard misfire —
  // would satisfy it just as well as correct behaviour (#2729 review F9).
  it('exports = fn is not treated as a default export', async () => {
    const { ids } = await nodesFor(
      'src/rebind.js',
      'exports = function (v) { return v; };\nmodule.exports.ok = function (v) { return v; };\n',
    );
    expect(ids).toContain('Function:src/rebind.js:ok');
    expect(ids).not.toContain('Function:src/rebind.js:exports');
    expect(ids).not.toContain('Function:src/rebind.js:rebind');
  });

  // F4: an anonymous default takes the FILE name. When that collides with a
  // callable the module already declares, the two merged onto one node and the
  // inner call resolved to itself — fabricating a self-recursion edge present
  // in no source. A fabricated edge is worse than a missing one.
  it('a default export whose derived name collides emits no merged node', async () => {
    const { ids } = await nodesFor(
      'src/format.js',
      'function format(v) { return String(v); }\nmodule.exports = function (v) { return format(v); };\n',
    );
    expect(ids).toContain('Function:src/format.js:format');
    expect(ids).not.toContain('Function:src/format.js:exports');
    expect(ids.filter((id) => id.endsWith(':format'))).toHaveLength(1);
  });

  // F6: `var Foo = function(){}` is the dominant pre-ES6 constructor form.
  // Owner lookup handled only declarations, so two same-named members
  // collapsed onto one unqualified node with no owner edges at all.
  it('variable-bound constructors own their prototype methods distinctly', async () => {
    const { ids, owners } = await nodesFor(
      'src/varctor.js',
      'var Foo = function () {};\nFoo.prototype.run = function (a) { return a; };\n' +
        'var Baz = function () {};\nBaz.prototype.run = function (a) { return !a; };\n',
    );
    expect(ids).toContain('Method:src/varctor.js:Foo.run');
    expect(ids).toContain('Method:src/varctor.js:Baz.run');
    expect(owners).toEqual([
      'Function:src/varctor.js:Baz -> Method:src/varctor.js:Baz.run',
      'Function:src/varctor.js:Foo -> Method:src/varctor.js:Foo.run',
    ]);
  });

  it('a non-exports receiver emits no node', async () => {
    const { labels } = await nodesFor(
      'src/plain.js',
      'const obj = {};\nobj.notAnExport = function () { return 1; };\n' +
        'self.alsoNot = () => 1;\nlocalThing.nope = function () { return 2; };\n',
    );
    expect(labels.filter((l) => l === 'Function' || l === 'Method')).toEqual([]);
  });

  // Top-level `this` is `undefined` in ESM, so it exports nothing there. This
  // gate is what keeps the CJS rule above from mis-indexing every ESM file.
  it('module-level this.X = fn in an ESM file is not an export', async () => {
    const { ids } = await nodesFor(
      'src/esmmod.js',
      "import { helper } from './helper.js';\n" +
        'this.notAnExport = function (v) { return helper(v); };\n' +
        'export const real = 1;\n',
    );
    expect(ids).not.toContain('Function:src/esmmod.js:notAnExport');
  });

  it('a file with no CJS or ESM signal does not claim a this export', async () => {
    const { ids } = await nodesFor(
      'src/neither.js',
      'this.ambiguous = function () { return 1; };\n',
    );
    expect(ids).not.toContain('Function:src/neither.js:ambiguous');
  });

  it('a CJS export shadowing a class emits no orphan Function twin', async () => {
    const { labels, ids } = await nodesFor(
      'src/twin.js',
      'class Dup { run() { return 1; } }\nexports.Dup = function () { return 2; };\n',
    );
    expect(ids).not.toContain('Function:src/twin.js:Dup');
    expect(labels.filter((l) => l === 'Function')).toEqual([]);
  });
});

describe('#2723 calls resolve to the CJS-exported function', () => {
  /** Names of the symbols that CALL `name`, resolved through the real pipeline. */
  const callersOf = async (
    files: { path: string; content: string }[],
    name: string,
    inFile?: string,
  ): Promise<string[]> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-2723-'));
    try {
      for (const file of files) {
        const full = path.join(dir, file.path);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, file.content, 'utf-8');
      }
      const { graph } = await runPipelineFromRepo(dir, () => {}, {
        workerPoolSize: 1,
        parseWorkerUrl: DIST_WORKER_URL,
      });
      const target = graph.nodes.find(
        (n) =>
          n.properties.name === name &&
          n.label === 'Function' &&
          (inFile === undefined || n.id.includes(`:${inFile}:`)),
      );
      expect(target).toBeDefined();
      const byId = new Map(graph.nodes.map((n) => [n.id, n]));
      return graph.relationships
        .filter((rel) => rel.type === 'CALLS' && rel.targetId === target!.id)
        .map((rel) => String(byId.get(rel.sourceId)?.properties.name ?? rel.sourceId))
        .sort();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it('binds only the declaring write to a CommonJS callable on cold and replayed graphs', async () => {
    const source = `exports.read = function () {};
module.exports.save = () => 1;
function shadow(module, exports, box) {
  module.exports.save = 2;
  exports.read = 3;
  box.read = 4;
}
function bare() { read(); return save; }
read();
save();`;
    await assertCachedCalls(
      { 'a.cjs': source, 'b.cts': source, 'native.mjs': source },
      [],
      ({ graph }) => {
        const writes = [...graph.iterRelationshipsByType('ACCESSES')]
          .filter((edge) => edge.reason === 'scope-resolution: write')
          .map((edge) => edge.id)
          .sort();
        expect(writes).toEqual([
          'rel:ACCESSES:File:a.cjs->Function:a.cjs:read:write:1:0:1:29',
          'rel:ACCESSES:File:a.cjs->Function:a.cjs:save:write:2:0:2:29',
          'rel:ACCESSES:File:b.cts->Function:b.cts:read:write:1:0:1:29',
          'rel:ACCESSES:File:b.cts->Function:b.cts:save:write:2:0:2:29',
        ]);
      },
    );
  });

  it('separates local callables from colliding export initializers on replay', async () => {
    const source = `function save() {}
exports.save = function () {};
function load() {}
module.exports.load = () => 1;
function local() { save(); load(); }
function keep() {}
exports.keep = keep;
function direct() { keep(); }
let cache = null;
exports.cache = function(v) { cache = v; return cache; };`;
    const files = ['out.cjs', 'out.cts'];
    await assertCachedCalls(
      { 'out.cjs': source, 'out.cts': source },
      files.flatMap((file) => [
        `Function:${file}:local -> Function:${file}:save`,
        `Function:${file}:local -> Function:${file}:load`,
        `Function:${file}:direct -> Function:${file}:keep`,
      ]),
      ({ graph }) => {
        const ids = (type: 'ACCESSES' | 'USES') =>
          [...graph.iterRelationshipsByType(type)].map((edge) => edge.id).sort();
        expect(ids('ACCESSES')).toEqual(
          files
            .flatMap((file) => [
              `rel:ACCESSES:File:${file}->Function:${file}:cache:write:10:0:10:56`,
              `rel:ACCESSES:File:${file}->Function:${file}:keep:write:7:0:7:19`,
              `rel:ACCESSES:Function:${file}:cache->Const:${file}:cache:read:10:48:10:53`,
            ])
            .sort(),
        );
        expect(ids('USES')).toEqual(
          files.map((file) => `rel:USES:File:${file}->Function:${file}:keep:7:15:7:19`),
        );
      },
    );
  });

  it('keeps live CommonJS assignments with their module across closures and cache replay', async () => {
    await assertCachedCalls(
      {
        'a.js': `exports.run = function (v) { return v; };
exports.check = function (v) { return exports.run(v); };
function local() {}
function missing() { return exports.local(); }
function shadow(exports) { return exports.run(); }
function cross() { return module.exports.run(); }`,
        'b.cts': `module.exports.run = (v: number) => v;
module.exports.check = (v: number) => module.exports.run(v);
function shadow(module: any) { return module.exports.run(); }
function cross() { return exports.run(); }`,
        'key.cjs':
          'exports.run = () => 1; exports[key] = null; function use() { return exports.run(); }',
        'replaced.cjs':
          'module.exports.run = () => 1; module.exports = {}; function use() { return module.exports.run(); }',
        'changed.cjs':
          'exports.run = () => 1; exports.run = null; function use() { return exports.run(); }',
        'escaped.cts': `exports.run = () => 1;
function clear(alias: any = exports) { alias.run = null; }
clear();
function use() { return exports.run(); }`,
        'native.mjs': 'exports.run = () => 1; function use() { return exports.run(); }',
      },
      [
        'Function:a.js:check -> Function:a.js:run',
        'Function:a.js:cross -> Function:a.js:run',
        'Function:b.cts:check -> Function:b.cts:run',
        'Function:b.cts:cross -> Function:b.cts:run',
        'File:escaped.cts -> Function:escaped.cts:clear',
      ],
    );
  });

  it('keeps CommonJS object exports with their actual importers on replay', async () => {
    const registry = String.raw`function r\u0075n() { return 1; }
let play = () => 2;
module.exports = { run, start: play };
play = undefined;`;
    const library =
      registry +
      `
function self() { return module.exports.start(); }
function detached() { return exports.run(); }`;
    const changed = `function cleared() { return 1; }
let replaced = () => 2;
replaced = undefined;
module.exports = { cleared, replaced };
module.exports.cleared = undefined;`;
    const client = (ext: string) => `const mod = require('./lib.${ext}');
const { run: direct, start: renamed } = require('./lib.${ext}');
const other = require('./changed.${ext}');
function invoke() { return mod.run(); }
function invokePair() { return mod.start(); }
function call() { return direct(); }
function callPair() { return renamed(); }
function unrelated(exports) { return exports.run(); }
function dynamic(receiver) { return receiver.start(); }
function invalid() { other.cleared(); other.replaced(); }`;
    const extensions = ['cjs', 'cts'];
    await assertCachedCalls(
      {
        'lib.cjs': library,
        'lib.cts': library,
        'decoy.cjs': registry,
        'decoy.cts': registry,
        'changed.cjs': changed,
        'changed.cts': changed,
        'app.cjs': client('cjs'),
        'app.cts': client('cts'),
      },
      extensions.flatMap((ext) => [
        `Function:lib.${ext}:self -> Function:lib.${ext}:play`,
        `Function:app.${ext}:invoke -> Function:lib.${ext}:r\\u0075n`,
        `Function:app.${ext}:invokePair -> Function:lib.${ext}:play`,
        `Function:app.${ext}:call -> Function:lib.${ext}:r\\u0075n`,
        `Function:app.${ext}:callPair -> Function:lib.${ext}:play`,
      ]),
      ({ graph }) => {
        const uses = [...graph.iterRelationshipsByType('USES')];
        for (const ext of extensions)
          expect(
            uses
              .filter((edge) => edge.sourceId === `File:lib.${ext}`)
              .map((edge) => edge.targetId)
              .sort(),
          ).toEqual([`Function:lib.${ext}:play`, `Function:lib.${ext}:r\\u0075n`]);
      },
    );
  });

  it('keeps CommonJS export keys out of bare value references on replay', async () => {
    // checkJs reports TS2304 for the unbound reads and TS18004 for the shorthand.
    // A property with the same name creates no local, even in its own module.
    await assertCachedCalls(
      {
        'direct.cjs': 'exports.f = () => 1; exports.run = f; exports.run();',
        'object.cts':
          'module.exports.f = () => 1; module.exports = {run: f}; module.exports.run();',
        'short.cts': 'exports.f = () => 1; module.exports = { f };',
        'collision.cjs':
          'function f(){ return 4; } exports.f = () => 1; exports.run = f; exports.run();',
        'inside.cts': 'exports.f = () => 1; function invoke() {function f(){} exports.run = f;}',
      },
      ['File:collision.cjs -> Function:collision.cjs:f'],
      ({ graph }) => {
        expect([...graph.iterRelationshipsByType('USES')].map((edge) => edge.id).sort()).toEqual([
          'rel:USES:File:collision.cjs->Function:collision.cjs:f:1:61:1:62',
          'rel:USES:Function:inside.cts:invoke->Function:inside.cts:invoke.f@0:40:1:69:1:70',
        ]);
      },
    );
  });

  it('keeps CommonJS export keys out of bare calls and callbacks on replay', async () => {
    await assertCachedCalls(
      {
        'alias.cjs': 'const e = exports; e.f = () => 1; e.f(); exports.run = f; f();',
        'named.cjs': 'module.exports = function f(){ return f(); }; const bag = { run:f }; f();',
        'derived.cjs': 'module.exports = function(){}; const bag = {run: derived}; derived();',
        'plain.cjs': 'function side(){}\nfunction top(){exports.f=()=>side(); exports.f();}',
        'free.cts': 'exports.f = () => 1; f();',
        'argument.cjs':
          'exports.f = () => 1; function consume(cb = () => 1) {return cb();} consume(f);',
        'user.cts': 'module.exports.f = () => 1; const fn = module.exports.f; fn();',
        'wrapper.cjs': 'exports.g = () => 0; this.f = () => 1; this.f(); f();',
        'lib.cjs': 'exports.f = () => 1; module.exports.run = () => exports.f(); exports.f();',
        'client.cjs': `const mod = require('./lib.cjs');
const { f } = require('./lib.cjs');
function fromObject() { return mod.f(); }
function fromBinding() { return f(); }
const bag = { run: f };`,
      },
      [
        'File:alias.cjs -> Function:alias.cjs:f',
        'Function:named.cjs:f -> Function:named.cjs:f',
        'Function:plain.cjs:top -> Function:plain.cjs:top.f@1:15',
        'Function:plain.cjs:top.f@1:15 -> Function:plain.cjs:side',
        'File:argument.cjs -> Function:argument.cjs:consume',
        'File:user.cts -> Function:user.cts:f',
        'File:wrapper.cjs -> Function:wrapper.cjs:f',
        'File:lib.cjs -> Function:lib.cjs:f',
        'Function:lib.cjs:run -> Function:lib.cjs:f',
        'Function:client.cjs:fromObject -> Function:lib.cjs:f',
        'Function:client.cjs:fromBinding -> Function:lib.cjs:f',
      ],
      ({ graph }) => {
        const calls = [...graph.iterRelationshipsByType('CALLS')].map((edge) => edge.id);
        expect(calls).toContain('rel:CALLS:File:alias.cjs->Function:alias.cjs:f:1:34:1:39');
        expect(calls).toContain('rel:CALLS:File:wrapper.cjs->Function:wrapper.cjs:f:1:39:1:47');
        expect([...graph.iterRelationshipsByType('USES')].map((edge) => edge.id)).toEqual([
          'rel:USES:File:client.cjs->Function:lib.cjs:f:5:19:5:20',
        ]);
      },
    );
  });

  it('waits for CommonJS member initialization in the module body on replay', async () => {
    const sameLine = 'module.exports.ready?.(); exports.ready = () => 1; module.exports.ready();';
    const fields = 'class C { static { module.exports.go?.(); } seen = module.exports.go(); }';
    await assertCachedCalls(
      {
        'same.cts': sameLine,
        'deferred.cjs': `function later() { return exports.ready(); }
exports.ready?.().go();
exports.ready = () => ({go() {}});
later();`,
        'argument.cts': `function side() { return 1; }
try { module.exports.ready(side()); } catch {}
module.exports.ready = (x: number) => x;`,
        'local.cjs': 'function local() {} exports.ready?.(); exports.ready = local;',
        'block.cjs':
          '{ const active = true; if (active) exports.ready?.(); } exports.ready = () => 1;',
        'object.cts': `function local() { return 1; }
module.exports.go?.(); module.exports = { go: local };
function after() { return module.exports.go(); }`,
        'empty.cjs': `function ready() {}
module.exports = {}; module.exports.ready?.(); module.exports = { ready };`,
        'repeated.cts': `function ready() {}
module.exports = { go: ready }; module.exports.go(); module.exports = { go: ready };`,
        'gap.cts': `function ready() {}
module.exports = { ready }; module.exports = {}; module.exports.ready?.(); module.exports = { ready };`,
        'shadow.cjs':
          'var exports = {ready() {}}; exports.ready(); module.exports.ready = () => 1;',
        'wrapped.cts': `const run = () => 1; const copy = run;
module.exports.go = copy; (module.exports.go)(); module.exports.go = () => 2;`,
        'literal.cjs': `module.exports = { go() {} }; module.exports['go']();`,
        'unbound.cjs': 'exports.f = () => 1; const alias = f; exports.run = alias; exports.run();',
        'unset.cjs': 'module.exports.go = f; module.exports.go?.(); var f = () => 1;',
        'getter.cjs': 'module.exports = { get go() { return () => 1; } }; module.exports.go();',
        'collapsed.cjs': 'exports.go = () => 1; exports.go(); exports.go = () => 2; exports.go();',
        'building.cjs': `function old() {} function next() {}
module.exports.go = old; module.exports = {go: next, seen: module.exports.go()};`,
        'building.cts': `function next() {}
module.exports = {go: next, seen: module.exports.go?.()};`,
        'hoisted.cjs': `function old() {} function next() {}
exports.go = old; change(); exports.go();
function change() { exports.go = next; }`,
        'hoisted.cts': `function old() {} function next() {}
module.exports.go = old; change(); module.exports.go();
function change() { module.exports = {go: next}; }`,
        'static.cts': `function old() {} function next() {} module.exports.go = old;
class C { static seen = module.exports.go(); }
module.exports = {go: next};`,
        'instance.cjs': `function next() {}
${fields}
module.exports = {go: next}; new C();`,
      },
      [
        'File:same.cts -> Function:same.cts:ready',
        'Function:deferred.cjs:later -> Function:deferred.cjs:ready',
        'File:deferred.cjs -> Function:deferred.cjs:later',
        'File:argument.cts -> Function:argument.cts:side',
        'Function:object.cts:after -> Function:object.cts:local',
        'File:repeated.cts -> Function:repeated.cts:ready',
        'File:shadow.cjs -> Method:shadow.cjs:exports.ready#0',
        'File:wrapped.cts -> Function:wrapped.cts:run',
        'File:literal.cjs -> Method:literal.cjs:go#0',
        'File:building.cjs -> Function:building.cjs:old',
        'File:hoisted.cjs -> Function:hoisted.cjs:change',
        'File:hoisted.cts -> Function:hoisted.cts:change',
        'Class:static.cts:C -> Function:static.cts:old',
        'Class:instance.cjs:C -> Function:instance.cjs:next',
        'File:instance.cjs -> Class:instance.cjs:C',
      ],
      ({ graph }) => {
        const calls = [...graph.iterRelationshipsByType('CALLS')];
        const edge = calls.find(({ sourceId }) => sourceId === 'File:same.cts');
        const start = sameLine.lastIndexOf('module.exports');
        expect(edge?.id.endsWith(`:1:${start}:1:${sameLine.length - 1}`)).toBe(true);
        const instance = calls.find(({ sourceId }) => sourceId === 'Class:instance.cjs:C');
        const field = fields.indexOf('module.exports.go()');
        expect(instance?.id.endsWith(`:2:${field}:2:${field + 'module.exports.go()'.length}`)).toBe(
          true,
        );
      },
    );
  });

  it('distinguishes immediate CommonJS calls on both sides of a replacement', async () => {
    const direct = (name: string) => `module.exports.go = ${name};`;
    const object = (name: string) => `module.exports = { go: ${name} };`;
    const program = (first: string, last: string) => `function earlier() {}
function later() {}
${first}
module.exports.go();
${last}
module.exports.go();`;
    const files = {
      'publish.cjs': program(direct('earlier'), object('later')),
      'overwrite.cts': program(object('earlier'), direct('later')),
      'repeated.cts': program(object('earlier'), object('later')),
      'direct.cjs': program(direct('earlier'), direct('later')),
    };
    await assertCachedCalls(
      files,
      Object.keys(files).flatMap((file) => [
        `File:${file} -> Function:${file}:earlier`,
        `File:${file} -> Function:${file}:later`,
      ]),
      ({ graph }) => {
        for (const edge of graph.iterRelationshipsByType('CALLS')) {
          const line = edge.targetId.endsWith(':earlier') ? 4 : 6;
          expect(edge.id.endsWith(`:${line}:0:${line}:19`)).toBe(true);
        }
      },
    );
  });

  it('same-file call resolves', async () => {
    expect(
      await callersOf(
        [
          {
            path: 'src/validate.js',
            content:
              'exports.areVariablesValid = function (v) { return !!v; };\n' +
              'exports.check = function (v) { return exports.areVariablesValid(v); };\n',
          },
        ],
        'areVariablesValid',
      ),
    ).toEqual(['check']);
  });

  it('cross-file require() member call resolves', async () => {
    expect(
      await callersOf(
        [
          {
            path: 'src/validate.js',
            content: 'exports.areVariablesValid = function (v) { return !!v; };\n',
          },
          {
            path: 'src/handler.js',
            content:
              "const validate = require('./validate');\n" +
              'function handle(v) { return validate.areVariablesValid(v); }\n',
          },
        ],
        'areVariablesValid',
      ),
    ).toEqual(['handle']);
  });

  // The graph-node rules accept `generator_function` for this form, so without
  // the matching scope declaration the node existed and nothing resolved to it.
  it('generator export resolves through both receiver forms', async () => {
    const files = [
      {
        path: 'src/gen.js',
        content:
          'exports.walk = function* () { yield 1; };\n' +
          'module.exports.crawl = function* () { yield 2; };\n',
      },
      {
        path: 'src/use.js',
        content:
          "const { walk, crawl } = require('./gen');\n" +
          'function drive() { return [...walk(), ...crawl()]; }\n',
      },
    ];
    expect(await callersOf(files, 'walk')).toEqual(['drive']);
    expect(await callersOf(files, 'crawl')).toEqual(['drive']);
  });

  // A CJS export assignment must not shadow a same-named `function X(){}` in
  // the same file. Registering a second module-scope declaration for `dup`
  // makes the name ambiguous and the resolver drops the intra-module edge
  // entirely — a silently missing caller, which is worse than the gap #2723
  // set out to close. Verified against base ff86ccf1e, where this edge exists.
  it('an exports assignment does not shadow a same-named declared function', async () => {
    expect(
      await callersOf(
        [
          {
            path: 'src/collide.js',
            content:
              'function dup(v) { return v; }\n' +
              'exports.dup = function (v) { return !v; };\n' +
              'function callIt(v) { return dup(v); }\n',
          },
        ],
        'dup',
      ),
    ).toEqual(['callIt']);
  });

  it('an exports alias resolves like a direct export', async () => {
    const files = [
      {
        path: 'src/alias.js',
        content:
          'const e = exports;\n' +
          'const m = module.exports;\n' +
          'e.aliased = function (v) { return v; };\n' +
          'm.viaModule = (v) => v;\n',
      },
      {
        path: 'src/aliasuse.js',
        content:
          "const { aliased, viaModule } = require('./alias');\n" +
          'function drive(v) { return [aliased(v), viaModule(v)]; }\n',
      },
    ];
    expect(await callersOf(files, 'aliased')).toEqual(['drive']);
    expect(await callersOf(files, 'viaModule')).toEqual(['drive']);
  });

  // In CommonJS, module-level `this` IS `module.exports`.
  it('module-level this.X = fn in a CJS file is an export', async () => {
    expect(
      await callersOf(
        [
          {
            path: 'src/cjsmod.js',
            content:
              "const dep = require('./dep');\n" +
              'this.topExport = function (v) { return dep(v); };\n',
          },
          { path: 'src/dep.js', content: 'module.exports = function (v) { return v; };\n' },
          {
            path: 'src/usecjs.js',
            content:
              "const { topExport } = require('./cjsmod');\n" +
              'function drive(v) { return topExport(v); }\n',
          },
        ],
        'topExport',
      ),
    ).toEqual(['drive']);
  });

  // `exports.fwd = lib.imported` assigns an existing symbol rather than a
  // literal, so no definition rule reaches it. Modelled as a re-export, NOT a
  // plain import binding: an import is private to its module, so importers of
  // the forwarding module resolved to nothing.
  it('a CJS re-export forwards to the original definition', async () => {
    const files = [
      {
        path: 'src/lib.js',
        content:
          'exports.imported = function (v) { return v; };\n' +
          'exports.second = function (v) { return !v; };\n',
      },
      {
        path: 'src/fwd.js',
        content:
          "const lib = require('./lib');\n" +
          "const { second } = require('./lib');\n" +
          'exports.forwarded = lib.imported;\n' +
          'exports.alsoForwarded = second;\n',
      },
      {
        path: 'src/usefwd.js',
        content:
          "const { forwarded, alsoForwarded } = require('./fwd');\n" +
          'function drive(v) { return [forwarded(v), alsoForwarded(v)]; }\n',
      },
    ];
    expect(await callersOf(files, 'imported')).toEqual(['drive']);
    expect(await callersOf(files, 'second')).toEqual(['drive']);
  });

  // ─── #2729 review regressions ──────────────────────────────────────────
  // Each of these failed against the pre-review build. They cover the two root
  // causes: a receiver identified by TEXT with no scope lookup, and a shadow
  // guard that reached only one of the export forms.

  // F2: the canonical UMD wrapper takes the exports object as a PARAMETER. A
  // text match called it a module export, invented a symbol, and deleted the
  // factory's real call edges.
  it('an `exports` parameter does not hijack the module (UMD factory)', async () => {
    expect(
      await callersOf(
        [
          { path: 'src/other.js', content: 'exports.noop = function (v) { return v; };\n' },
          {
            path: 'src/umd.js',
            content:
              "const other = require('./other');\n" +
              '(function (exports) {\n' +
              '  function publicApi(v) { return other.noop(v); }\n' +
              '  exports.publicApi = function (v) { return publicApi(v); };\n' +
              '})(this);\n',
          },
        ],
        'noop',
      ),
    ).toEqual(['publicApi']);
  });

  // F1: `const helper = require('./helper'); exports.helper = fn` resolved an
  // importer into the OTHER module's function — an edge in no source.
  it('a wrapper export does not resolve into the required module', async () => {
    expect(
      await callersOf(
        [
          { path: 'src/helper.js', content: 'exports.helper = function (v) { return v; };\n' },
          {
            path: 'src/wrap.js',
            content:
              "const helper = require('./helper');\nexports.helper = function (v) { return v; };\n",
          },
          {
            path: 'src/wrapuse.js',
            content:
              "const { helper } = require('./wrap');\nfunction driveWrap(v) { return helper(v); }\n",
          },
        ],
        'helper',
        'src/wrap.js',
      ),
    ).toEqual(['driveWrap']);
  });

  // F3 hole A: the alias receiver skipped the shadow guard, dropping a real edge.
  it('an aliased export does not shadow a same-named declared function', async () => {
    expect(
      await callersOf(
        [
          {
            path: 'src/aliasdup.js',
            content:
              'const e = exports;\nfunction dup(v) { return v; }\n' +
              'e.dup = function (v) { return !v; };\nfunction callIt(v) { return dup(v); }\n',
          },
        ],
        'dup',
      ),
    ).toEqual(['callIt']);
  });

  // F3 hole B: module-level `this` never reached the shadow guard at all.
  it('a module-level this export does not shadow a declared function', async () => {
    expect(
      await callersOf(
        [
          {
            path: 'src/thisdup.js',
            content:
              "const dep = require('./other2');\nfunction dup2(v) { return v; }\n" +
              'this.dup2 = function (v) { return !v; };\nfunction callIt2(v) { return dup2(v); }\n',
          },
          { path: 'src/other2.js', content: 'exports.noop = function (v) { return v; };\n' },
        ],
        'dup2',
      ),
    ).toEqual(['callIt2']);
  });

  // F8: the guard collected EVERY module-scope name, so an export colliding
  // with a plain variable was deleted outright — node and edge both gone.
  it('a non-callable variable of the same name does not delete the export', async () => {
    expect(
      await callersOf(
        [
          {
            path: 'src/cache.js',
            content:
              'let cache = null;\nexports.cache = function (v) { cache = v; return cache; };\n',
          },
          {
            path: 'src/cacheuse.js',
            content:
              "const { cache } = require('./cache');\nfunction driveCache(v) { return cache(v); }\n",
          },
        ],
        'cache',
      ),
    ).toEqual(['driveCache']);
  });

  it('cross-file destructured require() call resolves', async () => {
    expect(
      await callersOf(
        [
          {
            path: 'src/validate.js',
            content: 'exports.areVariablesValid = function (v) { return !!v; };\n',
          },
          {
            path: 'src/handler.js',
            content:
              "const { areVariablesValid } = require('./validate');\n" +
              'function handle(v) { return areVariablesValid(v); }\n',
          },
        ],
        'areVariablesValid',
      ),
    ).toEqual(['handle']);
  });
});
