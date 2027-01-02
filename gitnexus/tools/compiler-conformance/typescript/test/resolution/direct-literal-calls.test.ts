import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadParseCache, saveParseCache } from '../../../../../dist/storage/parse-cache.js';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { assertCachedCalls, assertCallAt } from '../../../support/cached-calls.js';
import { compareReports, relationshipSite } from '../../../compare.mjs';
import { graphDeclaration } from '../../../gitnexus-report.mjs';
import { compilerReport } from '../../compiler-report.mjs';
import { compareProject } from '../../check.mjs';

for (const file of ['app.js', 'app.ts', 'app.tsx']) {
  test('binds a block-local callable to its key and implementation in ' + file, async (t) => {
    const files = {
      [file]: `function first() { return 1; }
function second() { return 2; }
function make() { return () => first(); }
const api = { first };
export function top() { api.first(); }
export function local() { const api = { first }; api.first(); }
export function pair() { const api = { first: second }; api.first(); api.first(); }
export function result() { const api = { make }; const saved = api.make(); saved(); }
export function grouped() { const a = { take: ((first)) }; const b = { take: (second) }; a.take(); b.take(); }`,
    };
    const root = await mkdtemp(join(tmpdir(), 'gitnexus-local-callables-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const compilerOptions = {
      allowJs: true,
      checkJs: true,
      noEmit: true,
      target: 'ES2022',
      module: 'ESNext',
      jsx: 'preserve',
      types: [],
    };
    writeFixtureRepo(root, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
    const { counts } = await compareProject(root, { workerPoolSize: 1 });
    assert.equal(counts.CALLS, 9);
    assert.equal(counts.CALLABLE_PROPERTIES, 7);

    const fn = 'Function:' + file + ':';
    const invoke = (owner: string, key: string, target: string) => [
      fn + owner + ' -> Property:' + file + ':' + key,
      fn + owner + ' -> ' + fn + target,
    ];
    await assertCachedCalls(files, [
      ...invoke('top', 'api.first', 'first'),
      ...invoke('local', 'local.first@5:40', 'first'),
      ...invoke('pair', 'pair.first@6:39', 'second'),
      ...invoke('pair', 'pair.first@6:39', 'second'),
      ...invoke('result', 'result.make@7:41', 'make'),
      fn + 'result -> ' + fn + 'make.fn@2:25',
      fn + 'make.fn@2:25 -> ' + fn + 'first',
      ...invoke('grouped', 'grouped.take@8:40', 'first'),
      ...invoke('grouped', 'grouped.take@8:71', 'second'),
    ]);
  });

  test('never calls a displaced function or a local scalar namesake in ' + file, async () => {
    const fn = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `function first() { return 1; }
function second() { return 2; }
export function replace() { const api = { first }; api.first = second; api.first(); }
export function scalar() { const first = 1; const api = { first }; api.first(); }
export function shadow() { const first = 1; const api = { take: ((first)) }; api.take(); }`,
      },
      [fn + 'replace -> ' + fn + 'second'],
      ({ graph }) => {
        const [call] = [...graph.iterRelationshipsByType('CALLS')];
        assert.ok(call);
        assert.equal(graph.getNode(call.targetId)?.properties.startLine, 1);
      },
    );
  });

  test('binds copied literal fields to the original private object in ' + file, async (t) => {
    const files: Record<string, string> = {};
    const calls: string[] = [];
    for (const name of ['first', 'second']) {
      const source = name + file.slice(3);
      files[source] = `function pair() { return '${name}' }
const obj = { pair };
const alias = obj;
export function ${name}() { obj.pair(); alias.pair() }
export function shadow() {
 const obj = { pair: () => 'different' };
 return alias.pair();
}`;
      const fn = 'Function:' + source + ':';
      for (const caller of [name, name, 'shadow']) {
        calls.push(
          fn + caller + ' -> ' + fn + 'pair',
          fn + caller + ' -> Property:' + source + ':obj.pair',
        );
      }
    }
    const root = await mkdtemp(join(tmpdir(), 'gitnexus-copied-fields-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const compilerOptions = { allowJs: true, checkJs: true, noEmit: true, types: [] };
    writeFixtureRepo(root, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
    const { CALLS, CALLABLE_PROPERTIES } = compilerReport(root);
    const expected = [...CALLS.sites, ...CALLABLE_PROPERTIES.sites];
    assert.equal(expected.length, 12);
    await assertCachedCalls(files, calls, ({ graph }) => {
      const sites = Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => {
        const from = graph.getNode(edge.sourceId);
        const at = relationshipSite('CALLS', edge, from?.properties.filePath);
        assert.ok(at, edge.id);
        return {
          ...at,
          status: 'resolved',
          target: graphDeclaration(graph.getNode(edge.targetId)),
        };
      });
      compareReports({ sites: expected }, { sites });
    });
  });

  test('selects method keys from immutable lexical bindings in ' + file, async (t) => {
    const js = file === 'app.js';
    const library = js ? 'api.js' : 'api.ts';
    const user = js ? 'user' : 'user: User';
    const doc = js ? '/** @param {User} user */' : '';
    const method = 'Method:' + library + ':';
    const caller = 'Function:' + file + ':';
    const save = method + 'User.save#0';
    const load = method + 'User.load#0';
    const read = method + 'Result.read#0';
    const files = {
      [library]: `export class Result { read() { return 1; } }
export class Wrong { read() { return false; } }
export class User {
  /** @returns {Result} */
  save() { return new Result(); }
  load() { return 2; }
  /** @returns {Wrong} */
  key() { return new Wrong(); }
}
export class Other { save() {} }`,
      [file]: `import { User } from './api.js';
const key = 'save';
${doc}
export function literal(${user}) { return user['save']().read(); }
${doc}
export function chained(${user}) { return user[key]().read(); }
${doc}
export function grouped(${user}) { const copy = key; return (user[copy])(); }
${doc}
export function shadow(${user}) { const key = 'load'; return user?.[key]?.(); }
${doc}
export function local(${user}) { const save = 'load'; return user[save](); }
${doc}
export function other(${user}) { user.load = () => 0; return user[key](); }
${js ? "/** @param {User} user @param {'save'|'key'} key */" : ''}
export function runtime(${user}, key${js ? '' : ": 'save'|'key'"}) { return user[key]().read(); }
${js ? '/** @param {User} user @param {boolean} swap */' : ''}
export function mutable(${user}, swap${js ? '' : ': boolean'}) {
  ${js ? "/** @type {'save'|'load'} */ " : ''}let key${js ? '' : ": 'save'|'load'"} = 'save'; if (swap) key = 'load'; return user[key]();
}
${doc}
export function replace(${user}) { user[key] = replacement; return user[key](); }
${doc}
export function previous(${user}) { user[key](); user.save = replacement; return user[key](); }
${doc}
export function indirect(${user}) { const alias = user; alias.save = replacement; return user[key](); }
${doc}
export function repeated(${user}) { for (let n=0; n<2; ++n) { user[key](); user.save = replacement; } }
${doc}
export function reflected(${user}) { Object.assign(user, {save: replacement}); return user[key](); }
${doc}
export function explicit(${user}) { return user.key().read(); }
function replacement() { return {read() { return 0; }}; }
${js ? '/** @param {any} user */ ' : ''}export function opaque(user${js ? '' : ': any'}) { return user[key](); }
export function save() { return 0; }
export function plain() { return save(); }`,
    };
    // checkJs uses a project file. Only source files have replayable scope packs.
    const root = await mkdtemp(join(tmpdir(), 'gitnexus-method-keys-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    writeFixtureRepo(root, {
      ...files,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          allowJs: true,
          checkJs: true,
          strict: true,
          module: 'esnext',
          moduleResolution: 'bundler',
          noEmit: true,
          types: [],
        },
      }),
    });
    const sites = compilerReport(root).CALLS.sites;
    await assertCachedCalls(
      files,
      [
        save + ' -> Class:' + library + ':Result',
        method + 'User.key#0 -> Class:' + library + ':Wrong',
        caller + 'literal -> ' + save,
        caller + 'literal -> ' + read,
        caller + 'chained -> ' + save,
        caller + 'chained -> ' + read,
        caller + 'grouped -> ' + save,
        caller + 'shadow -> ' + load,
        caller + 'local -> ' + load,
        caller + 'other -> ' + save,
        caller + 'previous -> ' + save,
        caller + 'explicit -> ' + method + 'User.key#0',
        caller + 'explicit -> ' + method + 'Wrong.read#0',
        caller + 'plain -> ' + caller + 'save',
      ],
      ({ graph }) => {
        // A union or an overwritten method can retain a signature without
        // identifying one implementation. Check each published method call.
        const declarations = new Map([
          [save, library + '#5:2'],
          [load, library + '#6:2'],
          [read, library + '#1:22'],
          [method + 'User.key#0', library + '#8:2'],
          [method + 'Wrong.read#0', library + '#2:21'],
        ]);
        for (const edge of graph.iterRelationshipsByType('CALLS')) {
          if (!edge.targetId.startsWith(method)) continue;
          const at = relationshipSite('CALLS', edge, file);
          assert.ok(at);
          const site = sites.find(
            (s) => s.file === file && s.start === at.start && s.end === at.end,
          );
          assert.equal(site?.target, declarations.get(edge.targetId), edge.id);
        }
      },
    );
  });

  test('resolves immediate object calls at their value declarations in ' + file, async () => {
    const library =
      'export function first() {return 1} export function second() {return 2} export let changed = () => 3; if (Math.random()) changed = first; export let deferred = () => 4; export function replace() { deferred = second }';
    const caller = 'Function:' + file + ':pick';
    const fn = 'Function:library.js:';
    const source = `import { first, second, changed as maybe, deferred } from "./library.js";
export function pick() {
  ({ value: first }).value();
  ({ value: second })["value"]();
  ({ first }).first?.();
  (({ value: second }).value)();
}
export function unknown(extra = {}) {
  const key = Math.random() ? 'value' : 'other';
  ({ value: first, other: second })[key]();
  ({ value: first, ...extra }).value();
  ({ value: first, [key]: second }).value();
}
export function shared() {
  ({value:maybe}).value();
  ({value:deferred}).value();
}
export function written() {
  let selected = () => 3;
  if (Math.random()) selected = second;
  return ({ value:selected }).value();
}
export function saved() {
  return ({ value: first }).value;
}`;
    const expected = ['first', 'second', 'first', 'second'];
    await assertCachedCalls(
      {
        ['eval-' + file]: `export function replaced() {
      let selected = () => 1;
      eval("selected = () => 2");
      return ({ value: selected }).value();
    }`,
        'library.js': library,
        'decoy.js': library,
        [file]: source,
      },
      expected.map((name) => caller + ' -> ' + fn + name),
      ({ graph }) => {
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
            relationshipSite('CALLS', edge, file)?.start,
            relationshipSite('CALLS', edge, file)?.end,
            edge.targetId,
          ]).sort(),
          expected.map((name, i) => [
            i + 3 + ':2',
            i + 3 + ':' + source.split('\n')[i + 2].indexOf(';'),
            fn + name,
          ]),
        );
      },
    );
  });
}

for (const file of ['app.js', 'app.ts', 'app.tsx']) {
  test('follows immediate calls through literal keys and wrapped values in ' + file, async () => {
    const library = 'export function first() {return 1} export function second() {return 2}';
    const caller = 'Function:' + file + ':pick';
    const fn = 'Function:library.js:';
    const wrap = file === 'app.js' ? '(first)' : '(first as typeof first)';
    const source = `import { first, second } from "./library.js";
export function pick() {
  ({ "value": first }).value();
  ({ ["value"]: second })["value"]();
  ({ value: ${wrap} }).value();
  ({ 0: second })[0]();
  ({ inner: { value:first }}).inner.value();
  ({ inner: { second } })["inner"].second();
}
export function unknown(extra = {}) {
  const value = Math.random() ? "value" : "other";
  ({ inner: {value:first, other:second} }).inner[value]();
  ({ inner: {value:first, ...extra} }).inner.value();
  ({ inner: {value:first}, ...extra }).inner.value();
  ({ inner: {value:first, [value]:second} }).inner.value();
}
export function uncertain() {
  let selected=()=>0;
  if(Math.random()) selected=first;
  ({ inner: {"value":selected} }).inner.value();
}`;
    const expected = ['first', 'second', 'first', 'second', 'first', 'second'];
    await assertCachedCalls(
      { 'library.js': library, 'decoy.js': library, [file]: source },
      expected.map((name) => caller + ' -> ' + fn + name),
      ({ graph }) => {
        for (const type of ['CALLS', 'USES'] as const) {
          const slots = Array.from(graph.iterRelationshipsByType(type))
            .filter((edge) => edge.sourceId === caller)
            .map((edge) => [
              relationshipSite(type, edge, file)?.start,
              relationshipSite(type, edge, file)?.end,
              edge.targetId,
            ])
            .sort();
          assert.deepEqual(
            slots,
            expected.map((name, i) => {
              const text = source.split('\n')[i + 2];
              const from = type === 'CALLS' ? 2 : text.indexOf(name);
              return [
                i + 3 + ':' + from,
                i + 3 + ':' + (type === 'CALLS' ? text.indexOf(';') : from + name.length),
                fn + name,
              ];
            }),
          );
        }
      },
    );
  });
}

test('keeps the implementation and property of a function copied into a private literal', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gitnexus-copied-property-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = `import { actual as target } from './lib.js';
export function named(){
  const a=target; const b=a;
  const api={run:b};
  {const b=Math.random; const target=Math.random; api.run()}
}
export function shorthand(){
  const invoke=target; const api={invoke}; api.invoke()
}
export function direct(){
  const read=()=>1; const api={get:read}; api.get()
}
export function copied(){
  const local=()=>2; const copy=local;
  const api={get:copy}; api.get()
}
export function snapshot(){
  let saved=target; const api={call:saved};
  saved=Math.random; api.call()
}`;
  writeFixtureRepo(root, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        allowJs: true,
        checkJs: true,
        strict: true,
        noEmit: true,
        target: 'ESNext',
        module: 'Preserve',
        types: [],
      },
    }),
    'lib.js': 'export function actual(){return 1}',
    'app.ts': source,
    'other.js': source,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 10);
  assert.equal(counts.CALLABLE_PROPERTIES, 10);
});

test('distinguishes a live export from a saved value in private literal calls', async () => {
  const files: Record<string, string> = {};
  const expected: string[] = [];
  for (const ext of ['ts', 'js']) {
    const lib = 'lib' + ext + '.' + ext;
    const app = 'app' + ext + '.' + ext;
    files[lib] = `export let target=()=>1;
export default target;
target=Math.random;
export const other=()=>2;`;
    files[app] = `import saved,{target as changed,other} from './lib${ext}.js';
export function live(){ const obj={[Symbol.iterator]:changed}; obj[Symbol.iterator](); }
export function copy(){ const cb=changed; const obj={[Symbol.iterator]:cb}; obj[Symbol.iterator](); }
export function ordinary(){ const obj={get:changed}; obj.get(); }
export function snapshot(){ const cb=saved; const obj={[Symbol.iterator]:cb}; obj[Symbol.iterator](); }
export function captured(){ const cb=saved; const obj={get:cb}; obj.get(); }
export function replaced(){ const cb=changed; const obj={get:cb}; obj.get(); }
export function intact(){ const obj={[Symbol.iterator]:other}; obj[Symbol.iterator](); }`;
    expected.push(
      `Function:${app}:ordinary -> Property:${app}:ordinary.get@3:39`,
      `Function:${app}:snapshot -> Function:${lib}:target`,
      `Function:${app}:captured -> Property:${app}:captured.get@5:55`,
      `Function:${app}:captured -> Function:${lib}:target`,
      `Function:${app}:replaced -> Property:${app}:replaced.get@6:57`,
      `Function:${app}:intact -> Function:${lib}:other`,
    );
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    const copies = [...graph.iterRelationshipsByType('CALLS')].filter(
      (edge) => edge.reason === 'callable-value-flow',
    );
    assert.deepEqual(copies.map((edge) => edge.sourceId).sort(), [
      'Function:appjs.js:captured',
      'Function:appts.ts:captured',
    ]);
  });
});

test('keeps module registration reads distinct from a replaced live call target', async () => {
  const files: Record<string, string> = {
    'library.js': `export let target=()=>1;
export default target;
target=Math.random;
export const other=()=>2;`,
    'barrel.js': 'export { default, target, other } from "./library.js";',
  };
  const expected: string[] = [];
  for (const [file, source] of [
    ['client.ts', 'library'],
    ['other.js', 'barrel'],
  ]) {
    files[file] = `import saved, { target as changed, other } from "./${source}.js";
const direct = { run: changed };
const quoted = { ["run"]: changed };
const symbol = { [Symbol.iterator]: changed };
const held = { run: saved };
const fresh = { run: other };
export function live(){direct.run()}
export function bracket(){quoted["run"]()}
export function iterator(){symbol[Symbol.iterator]()}
export function snapshot(){held.run()}
export function intact(){fresh.run()}`;
    const from = 'Function:' + file + ':';
    expected.push(
      from + 'live -> Property:' + file + ':direct.run',
      from + 'bracket -> Property:' + file + ':quoted.run',
      from + 'snapshot -> Property:' + file + ':held.run',
      from + 'snapshot -> Function:library.js:target',
      from + 'intact -> Property:' + file + ':fresh.run',
      from + 'intact -> Function:library.js:other',
    );
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    const reads = [...graph.iterRelationshipsByType('USES')].filter(
      (edge) =>
        edge.reason === 'scope-resolution: value-ref' &&
        edge.targetId === 'Function:library.js:target',
    );
    for (const file of ['client.ts', 'other.js']) {
      const spans = reads
        .filter((edge) => edge.sourceId === 'File:' + file)
        .map((edge) => {
          const site = relationshipSite('USES', edge, file);
          return [site?.start, site?.end];
        });
      assert.deepEqual(spans.sort(), [
        ['2:22', '2:29'],
        ['3:26', '3:33'],
        ['4:36', '4:43'],
        ['5:20', '5:25'],
      ]);
    }
  });
});

test('orders a literal initializer and its immediate property write without moving earlier calls', async () => {
  const source = `function first() { return 1 }
function second() { return 2 }
function third() { return 3 }
const direct = { go: first }; direct.go = second;
const grouped = ({ go: first }); grouped.go = (second);
const chain = { go: first }; chain.go = third; chain.go = second;
const short = { first }; short.first = second;
const observed = { go: first }; readEarly(); observed.go = second;
const earlier = { go: first }, during = readMid(); earlier.go = second;
export function read(){ return direct.go() }
export function readGroup(){ return grouped.go() }
export function readChain(){ return chain.go() }
export function readShort(){ return short.first() }
export function readEarly(){ return observed.go() }
export function readMid(){ return earlier.go() }`;
  const expected: string[] = [];
  for (const file of ['typed.ts', 'plain.js']) {
    const fn = 'Function:' + file + ':';
    for (const caller of ['read', 'readGroup', 'readChain', 'readShort'])
      expected.push(fn + caller + ' -> ' + fn + 'second');
    for (const caller of ['readEarly', 'readMid'])
      expected.push(
        'File:' + file + ' -> ' + fn + caller,
        fn + caller + ' -> ' + fn + 'first',
        fn + caller + ' -> ' + fn + 'second',
      );
  }
  await assertCachedCalls({ 'typed.ts': source, 'plain.js': source }, expected, ({ graph }) => {
    const writes = [...graph.iterRelationshipsByType('USES')].filter(
      (edge) => edge.reason === 'scope-resolution: value-ref',
    );
    // Invocation order cannot erase any of the original registration reads.
    assert.equal(writes.length, 26);
  });
});

const replacedExportFiles = {
  'producer.js':
    'export let target = () => 1; export default target; target = Math.random; export const other = () => 2;',
  'hub.js': 'export { default, target, other } from "./producer.js";',
};

test('keeps an assignment read after a live binding changes without calling its old implementation', async () => {
  const files: Record<string, string> = { ...replacedExportFiles };
  const expected: string[] = [];
  for (const [file, source] of [
    ['client.ts', 'producer'],
    ['other.js', 'hub'],
  ]) {
    files[file] = `import saved, { target as changed, other } from "./${source}.js";
const global = {go:other}; global.go = changed;
export function indirect() { global.go() }
export function direct() { const obj={go:other}; obj.go=changed; obj.go() }
export function local() { const obj={go:other}; obj['go']=(changed); obj.go() }
export function captured() { const obj={go:other}; obj.go=saved; obj.go() }
export function reset() { const obj={go:changed}; obj.go=other; obj.go() }
export function shadow() { function changed(){return 7} const obj={go:other}; obj.go=changed; obj.go() }`;
    const fn = 'Function:' + file + ':';
    expected.push(
      fn + 'captured -> Function:producer.js:target',
      fn + 'reset -> Function:producer.js:other',
      fn + 'shadow -> ' + fn + 'shadow.changed@7:27',
    );
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    const reads = [...graph.iterRelationshipsByType('USES')].filter(
      (edge) =>
        edge.reason === 'scope-resolution: value-ref' &&
        edge.targetId === 'Function:producer.js:target',
    );
    for (const file of ['client.ts', 'other.js']) {
      const spans = reads
        .filter(
          (edge) =>
            edge.sourceId.startsWith('Function:' + file + ':') || edge.sourceId === 'File:' + file,
        )
        .map((edge) => {
          const site = relationshipSite('USES', edge, file);
          return [site?.start, site?.end];
        });
      // Assignment edges use the full RHS. On line 5 that includes the parentheses.
      assert.deepEqual(spans.sort(), [
        ['2:39', '2:46'],
        ['4:56', '4:63'],
        ['5:58', '5:67'],
        ['6:58', '6:63'],
        ['7:40', '7:47'],
      ]);
    }
  });
});

test('does not seed callback values from a replaced import via a direct read or copy', async () => {
  const files: Record<string, string> = { ...replacedExportFiles };
  const expected: string[] = [];
  for (const [file, source] of [
    ['consumer.ts', 'hub'],
    ['plain.js', 'producer'],
  ]) {
    const fn = 'Function:' + file + ':';
    const handlers = ['takeLive', 'takeAlias', 'takeSnapshot', 'takeOther'];
    const callbacks = handlers
      .map((name) =>
        file.endsWith('.ts')
          ? `function ${name}(cb:()=>number){return cb()}`
          : `/** @param {()=>number} cb */\nfunction ${name}(cb){return cb()}`,
      )
      .join('\n');
    files[file] = `import saved, { target as changed, other } from "./${source}.js";
${callbacks}
export function run() {
  const alias=changed;
  takeLive(changed);
  takeAlias(alias);
  takeSnapshot(saved);
  takeOther(other);
}
export function live() { changed() }
export function snapshot() { saved() }
export function copied() { const cb = changed; const obj={go:other}; obj.go=cb; obj.go() }
export function copiedSaved() { const cb = saved; const obj={go:other}; obj.go=cb; obj.go() }
export function beforeWrite() { let next=saved; const earlier=next; next=other; earlier() }
export function afterWrite() { let next=other; next=changed; next() }
export function stableWrite() { let next=changed; next=saved; next() }`;
    for (const name of handlers) expected.push(fn + 'run -> ' + fn + name);
    for (const name of ['snapshot', 'takeSnapshot', 'copiedSaved', 'beforeWrite', 'stableWrite'])
      expected.push(fn + name + ' -> Function:producer.js:target');
    expected.push(fn + 'takeOther -> Function:producer.js:other');
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    const callbacks = [...graph.iterRelationshipsByType('CALLS')]
      .filter((edge) => edge.reason === 'callable-value-flow' && edge.sourceId.includes(':take'))
      .map((edge) => edge.sourceId)
      .sort();
    assert.deepEqual(callbacks, [
      'Function:consumer.ts:takeOther',
      'Function:consumer.ts:takeSnapshot',
      'Function:plain.js:takeOther',
      'Function:plain.js:takeSnapshot',
    ]);
  });
});

test('links imported method keys by declaration through aliases and cache edits', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gitnexus-import-key-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const storage = join(root, 'store');
  const files: Record<string, string> = {};
  const keys = (value: string) => `export const key = '${value}';
const actual = key;
export { actual as alias };
export const zero = 0, blank = '', hash = '#run', text = '[Symbol.iterator]';`;
  for (const ext of ['ts', 'js']) {
    files[ext + '/keys.' + ext] = keys('run');
    files[ext + '/barrel.' + ext] = "export {alias as method} from './keys.js'";
    files[ext + '/main.' + ext] = `import { key, zero, blank, hash, text } from './keys.js'
import * as terms from './keys.js'
import { method as imported } from './barrel.js'
class Result { save(){} }
class Reader {
  run(){return new Result()}
  other(){return new Result()}
  key(){} '[key]'(){} 0(){} ''(){}
  #run(){} '#run'(){}
  [Symbol.iterator](){} '[Symbol.iterator]'(){}
}
function run(){}
export function use() {
  const c = new Reader();
  const copy = key;
  c[key]().save(); c[copy](); c[imported](); c[(key)](); c?.[key]?.(); c[terms.key]();
  c[zero](); c[blank](); c[hash](); c[text](); c[Symbol.iterator]();
  { const key = 'other'; c[key]() }
  return new Reader()[key]();
}`;
  }
  writeFixtureRepo(repo, {
    ...files,
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        moduleResolution: 'bundler',
        types: [],
        strict: true,
        checkJs: true,
        allowJs: true,
        noEmit: true,
      },
    }),
  });
  const identity = await runtimeParseIdentity();
  for (const [step, value] of ['run', 'run', 'other', 'run'].entries()) {
    if (step > 1) writeFixtureRepo(repo, { 'ts/keys.ts': keys(value) });
    const parseCache = await loadParseCache(storage, identity, storage);
    const { counts, pipeline } = await compareProject(repo, { workerPoolSize: 1, parseCache });
    assert.equal(counts.CALLS, 36);
    if (step) assert.equal(pipeline.parseCacheHitFileCount, step === 1 ? 6 : 5);
    assert.equal(pipeline.usedWorkerPool, step !== 1);
    await saveParseCache(storage, parseCache);
  }
});

test('withholds unknown imported keys even beside an empty-string method', async () => {
  const files: Record<string, string> = {};
  const expected: string[] = [];
  for (const ext of ['ts', 'js']) {
    const main = ext + '/main.' + ext;
    files[ext + '/keys.' + ext] = "export const known='run', empty=''; export let dynamic='run'";
    files[ext + '/left.' + ext] = "export const key='run'";
    files[ext + '/right.' + ext] = "export const key='other'";
    files[ext + '/barrel.' + ext] = "export * from './left.js';export * from './right.js'";
    files[main] = `import { known, empty, dynamic, missing } from './keys.js'
import {key} from './barrel.js'
import * as terms from './barrel.js'
class C { run(){} other(){} ''(){} missing(){} }
function replacement(){}
export function proof(){ const c=new C(); c[known](); c[empty]() }
export function uncertain(known){const c=new C(); c[known](); c[key](); c[terms.key](); c[dynamic](); c[missing]()}
export function replaced(){const c=new C(); const a=c; a.run=replacement; c[known]()}`;
    const owner = 'Function:' + main + ':';
    for (const fn of ['proof', 'uncertain', 'replaced'])
      expected.push(owner + fn + ' -> Class:' + main + ':C');
    for (const key of ['run', ''])
      expected.push(owner + 'proof -> Method:' + main + ':C.' + key + '#0');
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const ext of ['ts', 'js']) {
      const owner = 'Method:' + ext + '/main.' + ext + ':C.';
      assert.ok(graph.getNode(owner + 'missing#0'));
      assert.ok(graph.getNode(owner + 'other#0'));
    }
  });
});

test('preserves both reads when a named field replaces a computed data key', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gitnexus-computed-pair-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = `function first(){return 1}
function actual(){return 2}
export function replaced() {
  let key='run';
  const box={[key]:first,run:actual};
  return box.run();
}
export function grouped() {
  let key='run';
  const box={[(key)]:actual,run:first};
  return box.run();
}
export function distinct() {
  let key='other';
  const box={[key]:first,run:actual};
  return box.run();
}`;
  const compilerOptions = {
    target: 'ES2023',
    module: 'ESNext',
    moduleResolution: 'bundler',
    allowJs: true,
    checkJs: true,
    strict: true,
    noEmit: true,
    types: [],
  };
  writeFixtureRepo(root, {
    'tsconfig.json': JSON.stringify({ compilerOptions }),
    'one.ts': source,
    'two.js': source,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 6);
  assert.equal(counts.CALLABLE_PROPERTIES, 6);
  assert.equal(counts.FUNCTION_VALUES, 12);

  // Each receiver can select a different implementation at runtime. An
  // uncomputed __proto__ sets the prototype without replacing the own key.
  const controls = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function getter(flag=false) {
  let key='run';
  const box={run:first,get [key](){return flag?actual:spare}};
  return box.run();
}
export function method(flag=false) {
  let key='run'; if(flag) key='other';
  const box={run:first,[key](){return 2}};
  return box.run();
}
export function prototype(flag=false) {
  let value=first; if(flag) value=actual;
  let key='__proto__';
  const box={[key]:value,__proto__:spare};
  return box.__proto__();
}`;
  await assertCachedCalls({ 'one.ts': controls, 'two.js': controls }, []);
});

test('binds computed methods to the constant at their declaration and use', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gitnexus-method-key-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const compilerOptions = {
    allowJs: true,
    checkJs: true,
    strict: true,
    noEmit: true,
    target: 'ES2022',
    module: 'ESNext',
    types: [],
  };
  const source = `const key = 'read';
const copy = key;
class Base { [key]() { return 1 } }
class Sample extends Base {
  [copy]() { return this.plain() }
  plain() { return 2 }
  '[copy]'() { return 3 }
  self() { return this?.[key]?.() }
  base() { return super[(key)]() }
  nested() { return () => this[copy]() }
}
export function run() {
  const v = new Sample();
  return [v.read(), v[copy](), v[((key))](), v['[copy]']()];
}
export function block() {
  const key = 'other';
  class Local { [key]() {} }
  const v = new Local();
  v.other(); v[key]();
}`;
  const options = JSON.stringify({ compilerOptions });
  writeFixtureRepo(root, { 'tsconfig.json': options, 'main.js': source, 'other.ts': source });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 24);
  assert.equal(counts.METHOD_OVERRIDES, 2);
  // Writes keep the declared signature but can displace its implementation.
  // A runtime choice between two keys cannot establish a single target.
  const controls = `const key = 'read';
const next = () => 1;
class A { read() {return 0} call(){this.read=next; return this[key]()} }
class B { read() {return 0} call(){const self=this; self[key]=next; return this[key]()} }
class C { read() {return 0} constructor(){this.read=next} call(){return this[key]()} }
class D { read() {return 0} call(){Object.assign(this,{read:next}); return this[key]()} }
class E { read(){return 1} call(){const k=Math.random()?'read':'other'; return this[k]()} other(){return 2} }
class F { read(){return 1} call(){const key='other'; return this[key]()} other(){return 2} }
export { A, B, C, D, E, F };`;
  const replay: Record<string, string> = {};
  const expected: string[] = [];
  for (const file of ['main.js', 'other.ts']) {
    const control = 'control-' + file;
    replay[file] = source;
    replay[control] = controls;
    const fn = 'Function:' + file + ':';
    const method = 'Method:' + file + ':';
    const read = method + 'Sample.read#0';
    const local = fn + 'block -> ' + method + 'Local.other#0';
    const bound = fn + 'run -> ' + read;
    expected.push(
      fn + 'Sample.nested.fn@9:20 -> ' + read,
      fn + 'block -> Class:' + file + ':Local',
      local,
      local,
      fn + 'run -> Class:' + file + ':Sample',
      fn + 'run -> ' + method + 'Sample.[copy]#0',
      bound,
      bound,
      bound,
      method + 'Sample.base#0 -> ' + method + 'Base.read#0',
      read + ' -> ' + method + 'Sample.plain#0',
      method + 'Sample.self#0 -> ' + read,
      'Method:' + control + ':F.call#0 -> Method:' + control + ':F.other#0',
    );
  }
  await assertCachedCalls(replay, expected, ({ graph }) => {
    assert.deepEqual(
      [...graph.iterRelationshipsByType('METHOD_OVERRIDES')]
        .map((edge) => [edge.sourceId, edge.targetId])
        .sort(),
      ['main.js', 'other.ts'].map((file) => [
        'Class:' + file + ':Sample',
        'Method:' + file + ':Base.read#0',
      ]),
    );
  });
});

test('keeps an adjacent alias write on the original receiver and key', async () => {
  const source = `function first() { return 1 }
function second() { return 2 }
function third() { return 3 }
const original={go:first}; const alias=original; alias.go=second;
const mirror={go:first}; const held=mirror; mirror.go=second;
const same={go:first}, paired=same; paired.go=second;
const before={go:first}; const via=before, early=readEarly(); via.go=second;
const untouched={go:first};
const decoy={go:second}; const wrong=decoy; wrong.go=third;
export function readOriginal(){return original.go()}
export function readMirror(){return held.go()}
export function readSame(){return same.go()}
export function readEarly(){return before.go()}
export function readUntouched(){return untouched.go()}
export function readDecoy(){return decoy.go()}
export function local(){const inner={go:first}; const copy=inner; copy.go=second; return inner.go()}
const chain={go:first}; const next=chain; const last=next; last.go=second;
const shared={go:first}; const left=shared; const right=shared; right.go=second;
export function readChain(){return chain.go()}
export function readSibling(){return left.go()}`;
  const expected: string[] = [];
  for (const file of ['typed.ts', 'plain.js']) {
    const fn = 'Function:' + file + ':';
    const prop = 'Property:' + file + ':';
    for (const name of [
      'readOriginal',
      'readMirror',
      'readSame',
      'readChain',
      'readSibling',
      'local',
    ])
      expected.push(fn + name + ' -> ' + fn + 'second');
    expected.push(
      fn + 'readMirror -> ' + prop + 'mirror.go',
      fn + 'readChain -> ' + prop + 'chain.go',
      fn + 'readSibling -> ' + prop + 'shared.go',
      'File:' + file + ' -> ' + fn + 'readEarly',
      fn + 'readEarly -> ' + fn + 'first',
      fn + 'readEarly -> ' + fn + 'second',
      fn + 'readUntouched -> ' + prop + 'untouched.go',
      fn + 'readUntouched -> ' + fn + 'first',
      fn + 'readDecoy -> ' + fn + 'third',
    );
  }
  await assertCachedCalls({ 'typed.ts': source, 'plain.js': source }, expected, ({ graph }) => {
    const writes = [...graph.iterRelationshipsByType('USES')].filter(
      (edge) => edge.reason === 'scope-resolution: value-ref',
    );
    assert.equal(writes.length, 34);
  });
});

test('retains private owners through grouped literals and their copies', async () => {
  const source = `function first(){return 1}
function second(){return 2}
const root=({run:first}); const copy=root; copy.run=second;
const plain={save:first}; const via=(plain); via.save=second;
const untouched={run:first}; const other=({run:first}); const alias=(other); alias.run=second;
export function read(){return root.run()}
export function readCopy(){return via.save()}
export function local(){const item=(({open:first})); const temp=((item)); (temp)['open']=second; return item.open()}
export function separate(){return untouched.run()}`;
  const decoy = `function decoy(){return 0}
export const late={run:decoy,save:decoy,open:decoy}`;
  const expected: string[] = [];
  for (const file of ['typed.ts', 'plain.js']) {
    const fn = 'Function:' + file + ':';
    const prop = 'Property:' + file + ':';
    for (const name of ['read', 'readCopy', 'local'])
      expected.push(fn + name + ' -> ' + fn + 'second');
    expected.push(
      fn + 'readCopy -> ' + prop + 'plain.save',
      fn + 'separate -> ' + prop + 'untouched.run',
      fn + 'separate -> ' + fn + 'first',
    );
  }
  await assertCachedCalls(
    { 'typed.ts': source, 'plain.js': source, 'decoy.ts': decoy, 'decoy-js.js': decoy },
    expected,
    ({ graph }) => {
      const reads = [...graph.iterRelationshipsByType('USES')].filter(
        (edge) =>
          edge.reason === 'scope-resolution: value-ref' && edge.targetId.endsWith(':second'),
      );
      assert.equal(reads.length, 8);
    },
  );
});

test('tracks the original instance across grouped copies and respects explicit casts', async () => {
  const source = `class Left { run(){return 1} }
class Right { run(){return 2} }
export function before() {
  let item = new Left()
  const saved = ((item))
  item = new Right()
  return saved.run()
}
export function after() {
  let item
  item = new Left()
  item = new Right()
  const saved = (item)
  return saved.run()
}`;
  const casts = `class Other { inspect(){return 1} }
/** @param {Other} item */
export function cast(item) {
  const saved = /** @type {{ inspect: () => number }} */ ((item))
  return saved.inspect()
}`;
  const expected: string[] = [];
  for (const file of ['typed.ts', 'plain.js']) {
    const fn = 'Function:' + file + ':';
    for (const owner of ['Left', 'Right']) {
      expected.push(
        fn + 'before -> Class:' + file + ':' + owner,
        fn + 'after -> Class:' + file + ':' + owner,
      );
    }
    expected.push(
      fn + 'before -> Method:' + file + ':Left.run#0',
      fn + 'after -> Method:' + file + ':Right.run#0',
    );
  }
  await assertCachedCalls(
    { 'typed.ts': source, 'plain.js': source, 'casts.js': casts },
    expected,
    ({ graph }) => {
      assert.ok(graph.getNode('Method:casts.js:Other.inspect#0'));
    },
  );
});

test('keeps private object spreads separate after an adjacent replacement', async () => {
  const source = `function first(){return 1}
function second(){return 2}
const original={run:first}; const changed={...original}; changed.run=second;
const stable={save:first}; const snapshot={...stable};
export function readOriginal(){return original.run()}
export function readChanged(){return changed.run()}
export function readStable(){return stable.save()}
export function readSnapshot(){return snapshot.save()}
export function local(){const item=({open:first});const copy=({...((item))});(copy)['open']=second;return item.open()+copy.open()}`;
  const decoy = `function foreign(){return 0}
export const exposed={run:foreign,save:foreign,open:foreign}`;
  const expected: string[] = [];
  for (const file of ['app.ts', 'plain.js']) {
    const fn = 'Function:' + file + ':';
    const prop = 'Property:' + file + ':';
    expected.push(
      fn + 'readOriginal -> ' + prop + 'original.run',
      fn + 'readOriginal -> ' + fn + 'first',
      fn + 'readChanged -> ' + fn + 'second',
      fn + 'readStable -> ' + prop + 'stable.save',
      fn + 'readStable -> ' + fn + 'first',
      fn + 'readSnapshot -> ' + fn + 'first',
      fn + 'local -> ' + fn + 'first',
      fn + 'local -> ' + fn + 'second',
    );
  }
  await assertCachedCalls(
    {
      'app.ts': source + '\nconst unrelated=first;',
      'plain.js': source,
      'other.ts': decoy,
      'foreign.js': decoy,
    },
    expected,
    ({ graph }) => {
      const reads = [...graph.iterRelationshipsByType('USES')].filter(
        (edge) =>
          edge.reason === 'scope-resolution: value-ref' && edge.targetId.endsWith(':second'),
      );
      assert.equal(reads.length, 4);
    },
  );
});

test('keeps earlier values private when a later spread or field replaces every key', async () => {
  const source = `function first(){return 1}
function second(){return 2}
function third(){return 3}
const original={run:first};const changed={...original,run:second}
export function old(){return original.run()}
export function latest(){return changed.run()}
const a={load:first};const b={load:third,extra:second}
const joined={/* sources */ ...a, ... /* later */ b}
export function left(){return a.load()}
export function right(){return b.load()}
export function merged(){return joined.load()+joined.extra()}
export function local(){
 const a={load:third};const b={load:first};const result={...((a)),...((b))}
 return result.load()
}
export function nested(){
 const previous={run:second}; const result={...previous,run:((third))}
 return result.run()
}
const originalTwin={again:second};const twin={...originalTwin,...originalTwin}
export function repeated(){return twin.again()}`;
  const decoy = `function foreign(){return 0}
export const exposed={run:foreign,load:foreign,extra:foreign,again:foreign}`;
  const files = { 'typed.ts': source, 'plain.js': source, 'decoy.ts': decoy, 'extra.js': decoy };
  const sites = await choiceSignatures(files);
  assert.equal(sites.length, 18);
  const expected: string[] = [];
  for (const file of ['typed.ts', 'plain.js']) {
    const fn = 'Function:' + file + ':';
    const prop = 'Property:' + file + ':';
    expected.push(
      fn + 'old -> ' + prop + 'original.run',
      fn + 'latest -> ' + prop + 'changed.run',
      fn + 'left -> ' + prop + 'a.load',
      fn + 'right -> ' + prop + 'b.load',
      fn + 'nested -> ' + prop + 'nested.run@16:56',
      fn + 'old -> ' + fn + 'first',
      fn + 'latest -> ' + fn + 'second',
      fn + 'left -> ' + fn + 'first',
      fn + 'right -> ' + fn + 'third',
      fn + 'merged -> ' + fn + 'third',
      fn + 'merged -> ' + fn + 'second',
      fn + 'local -> ' + fn + 'first',
      fn + 'nested -> ' + fn + 'third',
      fn + 'repeated -> ' + fn + 'second',
    );
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    const calls = Array.from(graph.iterRelationshipsByType('CALLS')).filter((edge) =>
      edge.targetId.startsWith('Function:'),
    );
    const actual = calls.map((edge) => {
      const at = relationshipSite('CALLS', edge, graph.getNode(edge.sourceId)?.properties.filePath);
      assert.ok(at, edge.id);
      return { ...at, status: 'resolved', target: graphDeclaration(graph.getNode(edge.targetId)) };
    });
    compareReports({ sites }, { sites: actual });
  });
});

test('keeps writes through a copied callback on the spread receiver', async () => {
  const source = `function first(){return 1}
function second(){return 2}
function third(){return 3}
function writer(this:{go:typeof first}){this.go=second}
const a={go:first,set:writer};const b={go:third,set:writer}
const snapshot={...a,...b};if(Math.random()>0)snapshot.set()
export function left(){return a.go()}
export function right(){return b.go()}
export function later(){return snapshot.go()}
export function local(){
 const a={go:third,set:writer};const b={go:first,set:writer}
 const snapshot={...a,...b};snapshot.set();return snapshot.go()
}`;
  const decoy = `function foreign(){return 0}
export const exposed={go:foreign,set:foreign}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function writer(this:{go:typeof first})',
      '/** @this {{go:typeof first}} */\nfunction writer()',
    ),
    'decoy.ts': decoy,
    'extra.js': decoy,
  };
  const sites = await choiceSignatures(files);
  const expected: string[] = [];
  for (const file of ['typed.ts', 'plain.js']) {
    const fn = 'Function:' + file + ':';
    const prop = 'Property:' + file + ':';
    const writer = file.endsWith('.ts') ? 4 : 5;
    // The compiler still names the initial signature. Only the local write
    // is definite, and neither write mutates the spread's sources.
    assert.deepEqual(
      sites.filter((site) => site.file === file).map((site) => site.target),
      [writer, 1, 3, 3, writer, 1].map((line) => file + '#' + line + ':0'),
    );
    expected.push(
      'File:' + file + ' -> ' + fn + 'writer',
      fn + 'left -> ' + prop + 'a.go',
      fn + 'right -> ' + prop + 'b.go',
      fn + 'left -> ' + fn + 'first',
      fn + 'right -> ' + fn + 'third',
      fn + 'local -> ' + fn + 'writer',
      fn + 'local -> ' + fn + 'second',
    );
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const file of ['typed.ts', 'plain.js']) {
      const fn = 'Function:' + file + ':';
      assert.ok(graph.getNode(fn + 'later'));
      const writes = Array.from(graph.iterRelationshipsByType('USES')).filter(
        (edge) => edge.sourceId === fn + 'writer' && edge.targetId === fn + 'second',
      );
      assert.equal(writes.length, 1);
    }
  });
});

test('uses the winning declaration of each private spread key across nested shadows', async () => {
  const source = `function first(){return 1}
function second(){return 2}
function third(){return 3}
const a={go:first,other:second}
const b={go:third}
const merged={...a,...b}
export function left(){return a.go()+a.other()}
export function right(){return b.go()}
export function combined(){
 function third(){return 8}
 function second(){return 9}
 return merged.go()+merged.other()
}
const source={keep:first,swap:third}
const copy={...source,swap:second}
export function explicit(){return copy.keep()+copy.swap()}
export function local(){
 const a={go:second};const b={other:third};const merged={...a,...b}
 return merged.go()+merged.other()
}`;
  const decoy = `function foreign(){return 0}
export const exposed={go:foreign,other:foreign,keep:foreign,swap:foreign}`;
  const files = { 'typed.ts': source, 'plain.js': source, 'decoy.ts': decoy, 'extra.js': decoy };
  const sites = await choiceSignatures(files);
  assert.equal(sites.length, 18);
  const expected: string[] = [];
  for (const file of ['typed.ts', 'plain.js']) {
    const fn = 'Function:' + file + ':';
    const prop = 'Property:' + file + ':';
    expected.push(
      fn + 'left -> ' + prop + 'a.go',
      fn + 'left -> ' + prop + 'a.other',
      fn + 'right -> ' + prop + 'b.go',
      fn + 'explicit -> ' + prop + 'copy.swap',
      fn + 'left -> ' + fn + 'first',
      fn + 'left -> ' + fn + 'second',
      fn + 'right -> ' + fn + 'third',
      fn + 'combined -> ' + fn + 'third',
      fn + 'combined -> ' + fn + 'second',
      fn + 'explicit -> ' + fn + 'first',
      fn + 'explicit -> ' + fn + 'second',
      fn + 'local -> ' + fn + 'second',
      fn + 'local -> ' + fn + 'third',
    );
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const edge of graph.iterRelationshipsByType('CALLS')) {
      if (!edge.targetId.startsWith('Function:')) continue;
      const at = relationshipSite('CALLS', edge, graph.getNode(edge.sourceId)?.properties.filePath);
      assert.ok(at, edge.id);
      const site = sites.find(
        (s) => s.file === at.file && s.start === at.start && s.end === at.end,
      );
      assert.equal(site?.target, graphDeclaration(graph.getNode(edge.targetId)), edge.id);
    }
  });
});

test('keeps mixed spread imports separate from a mutable export and unrelated registrations', async () => {
  const files: Record<string, string> = {};
  const expected: string[] = [];
  for (const ext of ['js', 'ts']) {
    const file = 'client-' + ext + '.' + ext;
    const lib = 'lib-' + ext + '.' + ext;
    files[lib] = `export function stable(){return 1}
export function prior(){return 2}
export function updated(){return 3}
export let dynamic=prior
if(Math.random()>0)dynamic=updated`;
    files[file] = `import {stable as alias, dynamic} from './lib-${ext}.js'
function helper(){return 4}
const a={load:alias,skip:dynamic};const b={save:helper};
const joined={...a,...b}
export function selected(){function alias(){return 5};return joined.load()}
export function unknown(){return joined.skip()}
export function own(){function helper(){return 6};return joined.save()}
export function local(){const a={other:alias};const c={...a,done:helper};return c.other()}
export function stable(){return a.load()}
export function user(){return b.save()}`;
    files['decoy-' + ext + '.' + ext] = `function foreign(){return 7}
export const exposed={load:foreign,save:foreign,skip:foreign,other:foreign,done:foreign}`;
    const fn = 'Function:' + file + ':';
    const prop = 'Property:' + file + ':';
    const imported = 'Function:' + lib + ':stable';
    expected.push(
      fn + 'selected -> ' + imported,
      fn + 'local -> ' + imported,
      fn + 'own -> ' + fn + 'helper',
      fn + 'stable -> ' + prop + 'a.load',
      fn + 'stable -> ' + imported,
      fn + 'user -> ' + prop + 'b.save',
      fn + 'user -> ' + fn + 'helper',
    );
  }
  const sites = await choiceSignatures(files);
  // The declared signature of the mutable export is still prior. The
  // spread may have read either implementation at runtime.
  assert.equal(sites.length, 12);
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const ext of ['js', 'ts']) {
      const file = 'client-' + ext + '.' + ext;
      const lib = 'lib-' + ext + '.' + ext;
      assert.deepEqual(
        sites.filter((site) => site.file === file).map((site) => site.target),
        [lib + '#1:7', lib + '#2:7', file + '#2:0', lib + '#1:7', lib + '#1:7', file + '#2:0'],
      );
      assert.ok(graph.getNode('Function:' + file + ':unknown'));
    }
  });
});

test('keeps original and untouched spread callbacks private across writes to the copy', async () => {
  const source = `function first(){return 1}
function second(){return 2}
function third(){return 3}
const a={go:first};const b={save:third}
const joined={...a,...b};joined.go=second
export function original(){return a.go()}
export function untouched(){return b.save()}
export function changed(){const x={go:first},y={save:third};const z={...x,...y};z.go=second;return z.go()}
export function retained(){function third(){return 4};return joined.save()}
export function local(){
 const left={load:first};const right={keep:third};const both={...left,...right}
 both['load']=second;return both.keep()
}
const prior={send:third,deliver:first};const split={...prior};split.deliver=second
export function solo(){return split.send()}
export function dynamic(flag=false){
 const left={post:first};const right={read:third};const both={...left,...right}
 const key=flag?'post':'read';both[key]=second;return both.read()
}`;
  const decoy = `function foreign(){return 5}
export const other={go:foreign,save:foreign,load:foreign,keep:foreign,post:foreign,read:foreign,send:foreign,deliver:foreign}`;
  const files = { 'typed.ts': source, 'plain.js': source, 'decoy.ts': decoy, 'extra.js': decoy };
  const sites = await choiceSignatures(files);
  const expected: string[] = [];
  for (const file of ['typed.ts', 'plain.js']) {
    const fn = 'Function:' + file + ':';
    // The signature at z.go still points at first. The immediate assignment
    // writes second to the copy. An unknown key can replace either member.
    assert.deepEqual(
      sites.filter((site) => site.file === file).map((site) => site.target),
      [1, 3, 1, 3, 3, 3, 3].map((line) => file + '#' + line + ':0'),
    );
    expected.push(
      fn + 'original -> Property:' + file + ':a.go',
      fn + 'untouched -> Property:' + file + ':b.save',
      fn + 'original -> ' + fn + 'first',
      fn + 'untouched -> ' + fn + 'third',
      fn + 'changed -> ' + fn + 'second',
      fn + 'retained -> ' + fn + 'third',
      fn + 'local -> ' + fn + 'third',
      fn + 'solo -> ' + fn + 'third',
    );
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const file of ['typed.ts', 'plain.js']) {
      const fn = 'Function:' + file + ':';
      assert.ok(graph.getNode(fn + 'dynamic'));
      const reads = [...graph.iterRelationshipsByType('USES')]
        .filter(
          (edge) =>
            edge.sourceId === 'File:' + file && edge.reason === 'scope-resolution: value-ref',
        )
        .map((edge) => {
          const at = relationshipSite('USES', edge, file);
          return [at?.start, at?.end, edge.targetId];
        });
      assert.deepEqual(reads.sort(), [
        ['14:18', '14:23', fn + 'third'],
        ['14:32', '14:37', fn + 'first'],
        ['14:76', '14:82', fn + 'second'],
        ['4:12', '4:17', fn + 'first'],
        ['4:33', '4:38', fn + 'third'],
        ['5:35', '5:41', fn + 'second'],
      ]);
    }
  });
});

test('retains callback reads for unknown computed keys without registering an unrelated call', async () => {
  const files: Record<string, string> = {};
  const expected: string[] = [];
  for (const ext of ['js', 'ts']) {
    const file = 'app-' + ext + '.' + ext;
    const lib = 'lib-' + ext + '.' + ext;
    files[lib] = 'export function value(){return 3}';
    files[file] = `import {value as pick} from './lib-${ext}.js'
function initial(){return 1}
export function dynamic(flag=false){
 const left={one:initial};const right={two:initial};const obj={...left,...right}
 const key=flag?'one':'two';obj[key]=pick;return obj.one()
}
export function pair(flag=false){
 function pick(){return 2}
 const key=flag?'one':'two';return {[key]:((pick))}
}
export function grouped(){const o={go:initial};o[('go')]=pick;return o.go()}
export function symbol(){
 const it={[Symbol.iterator]:initial}
 it[Symbol.iterator]=pick;return it[Symbol.iterator]()
}
export function shadow(flag=false) {
 const Symbol=Object.freeze({iterator:flag?'go':'stop'})
 return {[Symbol.iterator]:pick}
}
export function opaque(flag=false) {
 const obj={go:initial,stop:initial},key=flag?'go':'stop'
 obj[key]=()=>0
 return obj
}
export function scalar(pick=0,key='go') {
 const obj={[key]:pick}
 obj[key]=pick
 return obj
}`;
    for (const caller of ['grouped', 'symbol'])
      expected.push('Function:' + file + ':' + caller + ' -> Function:' + lib + ':value');
  }
  await assertCachedValues(files, expected, 22);
});

test('shares immutable assignment keys with literal dispatch after lexical resolution', async () => {
  const files: Record<string, string> = {};
  const expected: string[] = [];
  for (const ext of ['js', 'ts']) {
    const app = 'app-' + ext + '.' + ext;
    const lib = 'lib-' + ext + '.' + ext;
    const caller = 'Function:' + app + ':';
    files[lib] = 'export function replacement(){return 2}';
    files[app] = `import {replacement as pick} from './lib-${ext}.js'
function first(){return 1}
function decoy(){return 0}
const key='read',saved=key
export function write(){
 const obj={read:first,key:decoy}
 obj[key]=pick;return obj.read()
}
export function local(){
 const key='other';const obj={read:first,other:decoy}
 obj[key]=pick;return obj.read()
}
export function copy(){
 const key='other';const obj={read:first,other:decoy}
 obj[((saved))]=pick;return obj.read()
}
export function prior(){
 const obj={read:first};const result=obj.read();obj[key]=pick;return result
}
export function overwrite(){
 const obj={read:first};obj[key]=pick;obj.read=decoy;return obj.read()
}
export function unreachable(){
 const obj={read:first};if(false)obj[key]=pick;return obj.read()
}
export function outer(){
 const obj={read:first}
 function never(){const copy=obj;copy[key]=pick}
 return obj.read()
}
export function opaque(){
 const obj={read:first};obj[key]=()=>0;return obj.read()
}
export function uncertain(flag=false){
 const key=flag?'read':'other';const obj={read:first,other:decoy}
 obj[key]=pick;return obj
}`;
    for (const fn of ['write', 'copy'])
      expected.push(caller + fn + ' -> Function:' + lib + ':replacement');
    for (const fn of ['local', 'prior', 'unreachable', 'outer'])
      expected.push(caller + fn + ' -> ' + caller + 'first');
    expected.push(caller + 'unreachable -> Property:' + app + ':unreachable.read@23:12');
    expected.push(caller + 'overwrite -> ' + caller + 'decoy');
  }
  // A compatible replacement retains first's signature. Check the RHS declaration as well.
  await assertCachedValues(files, expected, 44);
});

test('keeps accessor writes separate from installed callbacks on the same literal', async () => {
  const files: Record<string, string> = {};
  const expected: string[] = [];
  for (const ext of ['js', 'ts']) {
    const app = 'app-' + ext + '.' + ext;
    const lib = 'lib-' + ext + '.' + ext;
    const caller = 'Function:' + app + ':';
    files[lib] = 'export function replacement(){return 3}';
    files[app] = `import {replacement as pick} from './lib-${ext}.js'
function decoy(){return 0}
const key='read',keep='other'
export function direct(){
 const obj={get read(){return Math.random},set read(v){}}
 obj.read=pick;return obj.read()
}
export function quoted(){
 const obj={set read(v){},get read(){return Math.random}}
 obj['read']=pick;return obj.read()
}
export function indexed(){
 const obj={get [key](){return Math.random},set [key](v){}}
 obj[key]=pick;return obj.read()
}
export function alias(){
 const obj={get read(){return Math.random},set read(v){}}
 const x=obj;x[key]=pick;return x.read()
}
export function grouped(){
 const obj={get read(){return Math.random},set read(v){}}
 const copy=(obj),x=copy;x.read=pick;return x.read()
}
export function unchanged(){
 const obj={get read(){return Math.random},set read(v){}}
 let copy=(obj);copy[key]=pick;return copy.read()
}
export function retained(){
 const obj={get [key](){return Math.random},set [key](v){}}
 let copy=obj;const alias=copy;alias.read=pick;return alias.read()
}
export function sibling(){
 const obj={read:decoy,get [keep](){return Math.random},set [keep](v){}}
 obj[key]=pick;return obj.read()
}
export function separate(){
 const obj={read:decoy};obj[key]=pick;return obj.read()
}`;
    for (const fn of ['sibling', 'separate'])
      expected.push(caller + fn + ' -> Function:' + lib + ':replacement');
    files['mutable-' + ext + '.' + ext] = `import {replacement as pick} from './lib-${ext}.js'
export function untouched(){
 let obj={get read(){return Math.random},set read(v){}}
 obj.read=pick;return obj.read()
}`;
  }
  await assertCachedValues(files, expected, 24);
});

test('distinguishes a returned callback from the getter, its setter and inherited data', async () => {
  const source = `function saved() {}
function other() {}
function replacement() {}
export function local() {
  const obj = { get read() { const hidden = saved; return hidden; } };
  const result = obj.read();
  return result;
}
export function choice(ready = false) {
  const obj = { get read() { return ready ? saved : other; }, set read(v) {} };
  const alias = obj;
  alias.read = replacement;
  return obj.read();
}
export function changed() {
  let selected = saved;
  const obj = { get read() { return selected; }, set read(v) { selected = v; } };
  obj.read = replacement;
  return obj.read();
}
export function inherited() {
  const parent = { get read() { return saved; }, set read(v) {} };
  const obj = { __proto__: parent };
  function set() { obj.read = replacement; }
  set();
  return obj.read();
}
export function writable() {
  const parent = { read: saved };
  const obj = { __proto__: parent };
  obj.read = replacement;
  return obj.read();
}`;
  const files = { 'access.ts': source, 'access.js': source };
  const expected: string[] = [];
  for (const file of Object.keys(files)) {
    const fn = 'Function:' + file + ':';
    for (const [caller, target] of [
      ['local', 'saved'],
      ['choice', 'saved'],
      ['choice', 'other'],
      ['changed', 'replacement'],
      ['inherited', 'inherited.set@23:2'],
      ['inherited', 'saved'],
      ['writable', 'replacement'],
    ])
      expected.push(fn + caller + ' -> ' + fn + target);
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const file of Object.keys(files)) {
      const fn = 'Function:' + file + ':';
      for (const name of ['saved', 'other'])
        assertCallAt(graph, fn + 'choice', fn + name, '13:9:13:19');
      assert.ok(
        graph.getRelationship('rel:CALLS:' + fn + 'changed->' + fn + 'replacement:19:9:19:19'),
      );
      assertCallAt(graph, fn + 'inherited', fn + 'saved', '26:9:26:19');
    }
  });
});

test('follows the getter on the object returned by a setup method', async () => {
  const source = `function first() {}
function other() {}
function ignored() {}
export function fresh(ready = false) {
  const box = { setup() { return { get run() { return ready ? first : other; } }; } };
  return box.setup().run();
}
export function same() {
  const box = { setup() { this.run = ignored; return this; }, get run() { return first; }, set run(v) {} };
  return box.setup().run();
}
export function saved() {
  const menu = { get run() { const first = other; return first; }, set run(v) {} };
  menu.run = ignored;
  const box = { setup() { return menu; } };
  return box.setup().run();
}`;
  for (const file of ['setup.js', 'setup.ts']) {
    const fn = 'Function:' + file + ':';
    const method = 'Method:' + file + ':';
    const expected = [];
    for (const [name, row, callbacks] of [
      ['fresh', 4, ['first', 'other']],
      ['same', 8, ['first']],
      ['saved', 14, ['other']],
    ] as const) {
      expected.push(fn + name + ' -> ' + method + name + '.setup@' + row + ':16#0');
      for (const callback of callbacks) expected.push(fn + name + ' -> ' + fn + callback);
    }
    await assertCachedCalls({ [file]: source }, expected, ({ graph }) => {
      assert.ok(
        graph.getNode(fn + 'ignored'),
        'the function passed to the setter must still be indexed',
      );
      assertCallAt(graph, fn + 'same', fn + 'first', '10:9:10:26');
      assertCallAt(graph, fn + 'saved', fn + 'other', '16:9:16:26');
    });
  }
});

test('resolves a getter result through an adjacent inert setter without installing its argument', async () => {
  const source = `function prior(){return 1}
function next(){return 2}
const key='read'
export function straight(){
 const obj={get read(){return prior},set read(v){}}
 obj.read=next;return obj.read()
}
export function computed(){
 const obj={set [key](v){},get [key](){return (prior)}}
 obj[key]=(next);return obj.read()
}
export function quoted(){
 const obj={get ['read'](){return prior},set ['read'](v){}}
 obj['read']=next;return obj.read()
}
export function nested(){
 function local(){return 4}
 const obj={other:next,get read(){return local},set read(v){}}
 obj.read=next;return obj.read()
}
export function uncertain(choose=false){
 const obj={get read(){return prior},set read(v){if(choose)Object.defineProperty(this,'read',{value:v})}}
 obj.read=next;return obj.read()
}
export function mutable(choose=false){
 let selected=prior
 const obj={get read(){return selected},set read(v){}}
 obj.read=next;if(choose)selected=next;return obj.read()
}`;
  const files = { 'typed.ts': source, 'plain.js': source };
  const sites = await choiceSignatures(files);
  const expected: string[] = [];
  for (const file of Object.keys(files)) {
    const fn = 'Function:' + file + ':';
    // A setter with effects can change the member, and a later write can
    // change a captured binding. A signature alone cannot establish either.
    assert.deepEqual(
      sites.filter((site) => site.file === file).map((site) => site.target),
      [1, 1, 1, 17, 1, 1].map((line) => file + '#' + line + (line === 17 ? ':1' : ':0')),
    );
    for (const caller of ['straight', 'computed', 'quoted'])
      expected.push(fn + caller + ' -> ' + fn + 'prior');
    expected.push(fn + 'nested -> ' + fn + 'nested.local@16:1');
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const edge of graph.iterRelationshipsByType('CALLS')) {
      const owner = graph.getNode(edge.sourceId);
      const at = relationshipSite('CALLS', edge, owner?.properties.filePath);
      assert.ok(at, edge.id);
      const target = graphDeclaration(graph.getNode(edge.targetId));
      assert.deepEqual(
        sites.find((site) => site.file === at.file && site.start === at.start),
        { ...at, status: 'resolved', target },
      );
    }
  });
});

test('keeps a saved accessor separate from a replacement literal on the same binding', async () => {
  const source = `function replacement(){return 3}
const key='read'
export function initialized(){
 let obj;obj={get read(){return Math.random},set read(v){}}
 obj[key]=replacement;return obj.read()
}
export function reset(){
 let obj={read:Math.random};obj={get read(){return Math.random},set read(v){}}
 obj.read=replacement;return obj.read()
}
export function switched(){
 const target={get read(){return Math.random},set read(v){}}
 let obj={read:Math.random};obj=target;obj.read=replacement;return obj.read()
}
export function saved(){
 let obj={get read(){return Math.random},set read(v){}}
 const copy=obj;obj={read:Math.random}
 copy[key]=replacement;return copy.read()
}
export function plain(){
 let obj={get read(){return Math.random},set read(v){}}
 obj={read:Math.random};obj.read=replacement;return obj.read()
}
export function separate(){
 let obj={get read(){return Math.random},set read(v){}}
 {let obj={read:Math.random};obj.read=replacement;return obj.read()}
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [fn + 'plain -> ' + fn + 'replacement', fn + 'separate -> ' + fn + 'replacement'];
  });
  await assertCachedValues(files, expected, 12);
});

test('applies a computed assignment to the active mutable object without calling its old field', async () => {
  const source = `function prior(){return 1}
function next(){return 2}
function other(){return 3}
const key='read',copy=key
export function direct(){
 let obj={read:prior};obj[key]=next;return obj.read()
}
export function alias(){
 let obj={read:prior};obj[copy]=next;return obj.read()
}
export function earlier(){
 let obj={read:prior};const value=obj.read();obj[key]=next;return value
}
export function reset(){
 let obj={read:prior};obj[key]=next;obj={read:other};return obj.read()
}
export function hidden(){
 let obj={read:prior,second:other};{const key='second';obj[key]=next;return obj.read()}
}
export function repeated(){
 let obj={read:prior};obj.read=other;obj[key]=next;return obj.read()
}
export function deferred(){
 let obj={read:prior};function never(){obj[key]=next}return obj.read()
}
export function replaced(){
 let obj={read:other};obj={read:prior};obj[key]=next;return obj.read()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected: string[] = [];
  for (const file of Object.keys(files)) {
    const fn = 'Function:' + file + ':';
    // The declared signatures stay unchanged. Only a direct store on
    // the selected object changes the implementation at a later read.
    for (const caller of ['direct', 'alias', 'repeated', 'replaced'])
      expected.push(fn + caller + ' -> ' + fn + 'next');
    for (const caller of ['earlier', 'hidden', 'deferred'])
      expected.push(fn + caller + ' -> ' + fn + 'prior');
    expected.push(fn + 'reset -> ' + fn + 'other');
  }
  await assertCachedValues(files, expected, 40);
});

test('uses the full assignment RHS and the compiler identifier span for a grouped callback', async () => {
  const source = `function prior(){return 1}
function next(){return 2}
const key='read'
export function grouped(){
 let obj={read:prior}
 obj[key]=(next);return obj.read()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const sites = await choiceSignatures(files, 'FUNCTION_VALUES');
  const calls = Object.keys(files).map(
    (file) => 'Function:' + file + ':grouped -> Function:' + file + ':next',
  );
  await assertCachedCalls(files, calls, ({ graph }) => {
    const reads = [...graph.iterRelationshipsByType('USES')].filter(
      (edge) => edge.reason === 'scope-resolution: value-ref',
    );
    assert.equal(reads.length, 4);
    for (const file of Object.keys(files)) {
      const prefix = 'Function:' + file + ':';
      assert.deepEqual(
        sites
          .filter((site) => site.file === file)
          .map((site) => [site.start, site.end, site.target]),
        [
          ['5:15', '5:20', file + '#1:0'],
          ['6:11', '6:15', file + '#2:0'],
        ],
      );
      const spans = reads
        .filter((edge) => edge.sourceId === prefix + 'grouped')
        .map((edge) => {
          const site = relationshipSite('USES', edge, file);
          return [site?.start, site?.end, edge.targetId];
        });
      assert.deepEqual(spans.sort(), [
        ['5:15', '5:20', prefix + 'prior'],
        ['6:10', '6:16', prefix + 'next'],
      ]);
    }
  });
});

test('withholds a callback when a conditional receiver may route the write through a setter', async () => {
  const source = `function replacement(){return 3}
const key='read'
export function changed(flag=false){
 let obj={read:Math.random}
 if(flag)obj={get read(){return Math.random},set read(v){}}
 obj[key]=replacement;return obj.read()
}
export function original(flag=false){
 let obj={get read(){return Math.random},set read(v){}}
 if(flag)obj={read:Math.random}
 obj.read=replacement;return obj.read()
}
export function copied(flag=false){
 const candidate={get read(){return Math.random},set read(v){}}
 let obj={read:Math.random}
 if(flag){obj=candidate}
 const copy=obj;copy[key]=replacement;return copy.read()
}
export function hidden(flag=false){
 const candidate={read:Math.random}
 let obj={read:Math.random}
 if(flag){const candidate={get read(){return Math.random},set read(v){}};obj=candidate}
 obj.read=replacement;return obj.read()
}
export function untouched(flag=false){
 let obj={read:Math.random,other:Math.random}
 if(flag)obj={read:Math.random,get other(){return Math.random},set other(v){}}
 obj.read=replacement;return obj.read()
}
export function shadow(flag=false){
 const candidate={get read(){return Math.random},set read(v){}}
 let obj={read:Math.random}
 if(flag){const candidate={read:Math.random};obj=candidate}
 obj.read=replacement;return obj.read()
}
export function dead(flag=false){
 let obj={read:Math.random}
 if(flag){obj={get read(){return Math.random},set read(v){}};return 0}
 obj.read=replacement;return obj.read()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return ['untouched', 'shadow', 'dead'].map(
      (caller) => fn + caller + ' -> ' + fn + 'replacement',
    );
  });
  await assertCachedValues(files, expected, 14);
});

test('joins private object aliases when let names keep a single value', async () => {
  const source = `function prior(){return 1}
function replacement(){return 2}
function decoy(){return 3}
export function original(){
 let obj={read:prior};const alias=obj;alias.read=replacement;return alias.read()
}
export function copied(){
 const obj={read:prior};let alias=obj;alias.read=replacement;return alias.read()
}
export function both(){
 let obj={read:prior};let alias=obj;alias.read=replacement;return alias.read()
}
export function other(){
 let obj={read:decoy};let alias=obj;alias.read=replacement;return obj.read()
}
export function source(){
 let obj={read:prior};const alias=obj;obj.read=replacement;return alias.read()
}
export function differing(){
 let obj={read:prior};const alias=obj;obj.read=replacement;alias.read=decoy;return obj.read()
}
export function earlier(){
 let obj={read:prior};const alias=obj;const result=alias.read();obj.read=replacement;return result
}
export function array(){
 let obj={read:prior};const array=[obj];obj.read=replacement;return obj.read()
}
export function retained(){
 let obj={read:prior};const saved=()=>obj;obj.read=replacement;return obj.read()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      ...['original', 'copied', 'both', 'other', 'source', 'array', 'retained'].map(
        (caller) => fn + caller + ' -> ' + fn + 'replacement',
      ),
      fn + 'differing -> ' + fn + 'decoy',
      fn + 'earlier -> ' + fn + 'prior',
    ];
  });
  await assertCachedValues(files, expected, 38);
});

test('keeps a proved computed write on the same object through a saved callable', async () => {
  const source = `function prior(){return 1}
function replacement(){return 2}
function decoy(){return 3}
const key='read'
export function direct(){
 const obj={read:prior};obj[key]=replacement;const saved=obj.read;return saved()
}
export function through(){
 let obj={read:prior};const alias=obj;alias[key]=replacement;const saved=obj.read;return saved()
}
export function throughLet(){
 const obj={read:prior};let alias=obj;alias[key]=replacement;const saved=alias.read;return saved()
}
export function earlier(){
 let obj={read:prior};let alias=obj;alias[key]=replacement;const saved=alias.read;alias.read=decoy;return saved()
}
export function aliasCall(){
 let obj={read:prior};const alias=obj;alias[key]=replacement;return obj.read()
}
export function literalCall(){
 const obj={read:prior};let alias=obj;alias[key]=replacement;return alias.read()
}
export function uncertain(flag=false){
 const key=flag?'read':'other'
 let obj={read:prior,other:decoy};const alias=obj;alias[key]=replacement;const saved=obj.read;return saved()
}
export function conditional(flag=false){
 let obj={read:prior};const alias=obj;if(flag)alias[key]=replacement;const saved=obj.read;return saved()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return ['direct', 'through', 'throughLet', 'earlier', 'aliasCall', 'literalCall'].map(
      (caller) => fn + caller + ' -> ' + fn + 'replacement',
    );
  });
  await assertCachedValues(files, expected, 36);
});

test('keeps a computed write tied to its verified key when unrelated assignments compact the captures', async () => {
  const header = `function first(){return 1}
function replacement(){return 2}
function decoy(){return 3}
const key='read'`;
  const direct =
    header +
    `
function unrelated(){let f=first;f=decoy}
export function direct(){
 const obj={read:first};obj[key]=replacement;const saved=obj.read;return saved()
}`;
  const uncertain =
    header +
    `
function unrelated(){let f=first;f=decoy;f=replacement}
export function uncertain(flag=false){
 const k=flag?'read':'other'
 const another={read:decoy};const obj={read:first,other:decoy}
 obj[k]=replacement;another.read=decoy;const saved=obj.read;return saved()
}`;
  const files = { 'a.ts': direct, 'b.js': direct, 'c.ts': uncertain, 'd.js': uncertain };
  const expected = ['a.ts', 'b.js'].map(
    (file) => 'Function:' + file + ':direct -> Function:' + file + ':replacement',
  );
  await assertCachedValues(files, expected, 14);
});

test('keeps an untouched object copy bound to its original fields across a later literal reassignment', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function decoy(){return 3}
export function copied(){
 let obj={read:first};const alias=obj;obj={read:later};return alias.read()
}
export function original(){
 let obj={read:decoy};const alias=obj;obj={read:later};return obj.read()
}
export function earlier(){
 let obj={read:first};const alias=obj;const value=alias.read();obj={read:decoy};return value
}
export function different(){
 let obj={read:first,keep:decoy};const alias=obj;obj={read:decoy,keep:first};return alias.keep()
}
export function both(){
 let obj={read:first};const alias=obj;obj={read:later};return alias.read()+obj.read()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      ...['copied', 'earlier', 'both'].map((caller) => fn + caller + ' -> ' + fn + 'first'),
      ...['original', 'both'].map((caller) => fn + caller + ' -> ' + fn + 'later'),
      fn + 'different -> ' + fn + 'decoy',
    ];
  });
  await assertCachedValues(files, expected, 24);
});

test('separates writes through an earlier object copy from stores on its replacement', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
export function after(){
 let obj={read:first};const alias=obj;obj={read:later};alias.read=installed;return alias.read()+obj.read()
}
export function before(){
 let obj={read:first};const alias=obj;alias.read=installed;obj={read:later};return alias.read()+obj.read()
}
export function prior(){
 let obj={read:first};const alias=obj;alias.read=installed;const v=obj.read();obj={read:later};return v
}
export function earlier(){
 let obj={read:first};const alias=obj;const v=alias.read();alias.read=installed;obj={read:later};return v
}
export function extracted(){
 let obj={read:first};const alias=obj;alias.read=installed;obj={read:later};const saved=alias.read;return saved()
}
export function different(){
 let obj={read:first,keep:later};let alias=obj;obj={read:later,keep:first};alias['read']=installed;return alias.keep()+obj.keep()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      ...['before', 'after', 'prior', 'extracted'].map(
        (caller) => fn + caller + ' -> ' + fn + 'installed',
      ),
      ...['before', 'after', 'different'].map((caller) => fn + caller + ' -> ' + fn + 'later'),
      ...['earlier', 'different'].map((caller) => fn + caller + ' -> ' + fn + 'first'),
    ];
  });
  await assertCachedValues(files, expected, 40);
});

test('keeps object reassignments distinct when a named method changes a copied field', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
function writer(this:{read:typeof first}){this.read=installed}
export function local(){
 let obj={read:first,write:writer};const alias=obj;obj={read:later,write:writer};alias.write();return alias.read()
}
export function through(){
 let obj={read:first,write:writer};const alias=obj;obj.write();obj={read:later,write:writer};return alias.read()
}
export function replacement(){
 let obj={read:first,write:writer};const alias=obj;obj={read:later,write:writer};obj.write();return obj.read()
}
export function independent(){
 let obj={read:first,write:writer};const alias=obj;obj={read:later,write:writer};alias.write();return obj.read()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function writer(this:{read:typeof first})',
      '/** @this {{read:typeof first}} */\nfunction writer()',
    ),
  };
  const sites = await choiceSignatures(files);
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    const writer = file.endsWith('.ts') ? 4 : 5;
    // The declaration constrains the signature. Only the allocation
    // receiving the call to writer executes the installed function.
    assert.deepEqual(
      sites.filter((site) => site.file === file).map((site) => site.target),
      [writer, 1, writer, 1, writer, 1, writer, 1].map((line) => file + '#' + line + ':0'),
    );
    return [
      ...['local', 'through', 'replacement', 'independent'].map(
        (caller) => fn + caller + ' -> ' + fn + 'writer',
      ),
      ...['local', 'through', 'replacement'].map(
        (caller) => fn + caller + ' -> ' + fn + 'installed',
      ),
      fn + 'independent -> ' + fn + 'later',
    ];
  });
  await assertCachedValues(files, expected, 34);
});

test('resolves a lexical key on a retained object without changing the replacement', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
const key='read'
export function after(){
 let obj={read:first};const alias=obj;obj={read:later};alias[key]=installed;return alias.read()+obj.read()
}
export function previous(){
 let obj={read:first};const alias=obj;alias[key]=installed;const v=obj.read();obj={read:later};return v
}
export function shadow(){
 let obj={read:first,keep:later};const alias=obj;obj={read:later,keep:first};const key='keep';alias[key]=installed;return alias.read()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      ...['after', 'previous'].map((caller) => fn + caller + ' -> ' + fn + 'installed'),
      fn + 'after -> ' + fn + 'later',
      fn + 'shadow -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 22);
});

test('withholds uncertain calls only on the retained allocation and affected key', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
export function conditional(flag=false){
 let obj={read:first};const alias=obj;obj={read:later};if(flag)alias.read=installed;return alias.read()+obj.read()
}
export function unknown(flag=false){
 let obj={read:first,keep:later};const alias=obj;obj={read:later,keep:first}
 alias[flag?'read':'keep']=installed;return alias.keep()+obj.keep()
}
export function unaffected(flag=false){
 let obj={read:first,keep:later};const alias=obj;obj={read:later,keep:first}
 if(flag)alias.read=installed;return alias.keep()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'conditional -> ' + fn + 'later',
      fn + 'unknown -> ' + fn + 'first',
      fn + 'unaffected -> ' + fn + 'later',
    ];
  });
  await assertCachedValues(files, expected, 26);
});

test('keeps the value read through a retained copy before a second write', async () => {
  const source = `function first(){return 1}
function installed(){return 2}
function later(){return 3}
export function saved(){
 let obj={read:first};const alias=obj;obj={read:later}
 alias.read=installed;const held=alias.read;alias.read=later;return held()
}
export function staticKey(){
 let obj={read:first};const alias=obj;obj={read:later}
 alias['read']=installed;const held=alias.read;alias.read=first;return held()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return ['saved', 'staticKey'].map((caller) => fn + caller + ' -> ' + fn + 'installed');
  });
  await assertCachedValues(files, expected, 16);
});

test('tracks which allocation a direct field store reaches across source reassignment', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
const key='read'
export function before(){
 let obj={read:first};const alias=obj;obj.read=installed;obj={read:later};return alias.read()+obj.read()
}
export function after(){
 let obj={read:first};const alias=obj;obj={read:later};obj.read=installed;return alias.read()+obj.read()
}
export function prior(){
 let obj={read:first};const alias=obj;const v=alias.read();obj['read']=installed;obj={read:later};return v
}
export function indexed(){
 let obj={read:first};const alias=obj;obj[key]=installed;obj={read:later};return alias.read()
}
export function other(){
 let obj={read:first,keep:later};const alias=obj;obj={read:later,keep:first};obj.keep=installed;return alias.keep()+obj.keep()
}`;
  const files = { 'typed.ts': source, 'plain.js': source };
  const sites = await choiceSignatures(files);
  const expected = Object.keys(files).flatMap((file) => {
    // Both calls have the initializer's signature even when the assigned
    // callback is the only function that can run.
    assert.deepEqual(
      sites.filter((site) => site.file === file).map((site) => site.target),
      [1, 1, 1, 1, 1, 1, 2, 2].map((line) => file + '#' + line + ':0'),
    );
    const fn = 'Function:' + file + ':';
    return [
      ...['before', 'after', 'indexed', 'other'].map(
        (caller) => fn + caller + ' -> ' + fn + 'installed',
      ),
      ...['after', 'prior'].map((caller) => fn + caller + ' -> ' + fn + 'first'),
      ...['before', 'other'].map((caller) => fn + caller + ' -> ' + fn + 'later'),
    ];
  });
  await assertCachedValues(files, expected, 34);
});

test('keeps conditional source writes on their possible receiver and field', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
export function before(flag=false){
 let obj={read:first};const alias=obj;if(flag)obj.read=installed;obj={read:later};return alias.read()+obj.read()
}
export function after(flag=false){
 let obj={read:first};const alias=obj;obj={read:later};if(flag)obj.read=installed;return alias.read()+obj.read()
}
export function unknown(flag=false){
 let obj={read:first,keep:later};const alias=obj;obj={read:later,keep:first}
 obj[flag?'read':'keep']=installed;return alias.read()+obj.keep()
}`;
  const files = { 'typed.ts': source, 'plain.js': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'before -> ' + fn + 'later',
      fn + 'after -> ' + fn + 'first',
      fn + 'unknown -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 22);
});

test('preserves a saved callback from the allocation current at extraction', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
const key='read'
export function earlier(){
 let obj={read:first};const alias=obj;const saved=alias.read;obj.read=installed;obj={read:later};return saved()
}
export function through(){
 let obj={read:first};const alias=obj;obj.read=installed;const saved=alias.read;obj={read:later};return saved()
}
export function copy(){
 let obj={read:first};const alias=obj;obj[key]=installed;obj={read:later};const saved=alias.read;return saved()
}
export function reset(){
 let obj={read:first};const alias=obj;obj.read=installed;obj={read:later};const saved=obj.read;return saved()
}
export function current(){
 let obj={read:first};const alias=obj;obj={read:later};obj.read=installed;const saved=obj.read;return saved()
}
export function uncertain(flag=false){
 let obj={read:first};const alias=obj;if(flag)obj.read=installed;const saved=alias.read;obj={read:later};return saved()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      ...['through', 'copy', 'current'].map((caller) => fn + caller + ' -> ' + fn + 'installed'),
      fn + 'earlier -> ' + fn + 'first',
      fn + 'reset -> ' + fn + 'later',
    ];
  });
  await assertCachedValues(files, expected, 36);
});

test('keeps exposures and earlier reads on the allocation that escaped', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
function decoy(){return 4}
export function initial(flag=false){
 let obj={read:first};const alias=obj;const refs=[obj];obj.read=installed;obj={read:later}
 if(flag)refs[0].read=decoy;return alias.read()+obj.read()
}
export function through(flag=false){
 let obj={read:first};const alias=obj;obj.read=installed;obj={read:later};const refs=[alias]
 if(flag)refs[0].read=decoy;return alias.read()+obj.read()
}
export function reset(flag=false){
 let obj={read:first};const alias=obj;obj.read=installed;obj={read:later};const refs=[obj]
 if(flag)refs[0].read=decoy;return alias.read()+obj.read()
}
export function prior(flag=false){
 let obj={read:first};const alias=obj;const value=alias.read();obj.read=installed;const refs=[obj];obj={read:later}
 if(flag)refs[0].read=decoy;return value
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      ...['initial', 'through'].map((caller) => fn + caller + ' -> ' + fn + 'later'),
      fn + 'reset -> ' + fn + 'installed',
      fn + 'prior -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 32);
});

test('isolates assignments to both allocations when a source and its copy stay private', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
function selected(){return 4}
export function separate(){
 let obj={read:first};const alias=obj;obj.read=installed;obj={read:later};obj.read=selected;return alias.read()+obj.read()
}
export function both(){
 let obj={read:first};const alias=obj;obj={read:later};alias.read=installed;obj.read=selected;return alias.read()+obj.read()
}
export function earlier(){
 let obj={read:first};const alias=obj;obj.read=installed;const saved=alias.read;obj={read:later};obj.read=selected;return saved()+obj.read()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return ['separate', 'both', 'earlier'].flatMap((caller) => [
      fn + caller + ' -> ' + fn + 'installed',
      fn + caller + ' -> ' + fn + 'selected',
    ]);
  });
  await assertCachedValues(files, expected, 24);
});

test('distinguishes private aliases from a deferred write to the source', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
export function through(){
 let obj={read:first};const alias=obj;const copy=obj;obj={read:later};alias.read=installed
 return copy.read()+obj.read()
}
export function deferred(flag=false){
 let obj={read:first};const alias=obj;function update(){obj.read=installed}
 if(flag)update();obj={read:later};return alias.read()
}`;
  const files = { 'typed.ts': source, 'plain.js': source };
  const sites = await choiceSignatures(files);
  const expected = Object.keys(files).flatMap((file) => {
    assert.ok(sites.some((site) => site.file === file && site.target === file + '#9:38'));
    const fn = 'Function:' + file + ':';
    return [
      fn + 'through -> ' + fn + 'installed',
      fn + 'through -> ' + fn + 'later',
      fn + 'deferred -> ' + fn + 'deferred.update@8:38',
    ];
  });
  await assertCachedValues(files, expected, 12);
});

test('selects each stored callback at extraction and invocation on retained objects', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function selected(){return 3}
function next(){return 4}
export function repeat(){
 let obj={read:first};const alias=obj;alias.read=selected;obj={read:later};alias.read=next;return alias.read()
}
export function saved(){
 let obj={read:first};const alias=obj;obj.read=selected;const held=alias.read;obj={read:later};alias.read=next;return alias.read()+held()
}
export function pair(){
 let obj={read:first,keep:later};const alias=obj;obj={read:later,keep:first};alias.read=selected;alias.keep=next;return alias.read()+alias.keep()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      ...['repeat', 'saved', 'pair'].map((caller) => fn + caller + ' -> ' + fn + 'next'),
      ...['saved', 'pair'].map((caller) => fn + caller + ' -> ' + fn + 'selected'),
    ];
  });
  await assertCachedValues(files, expected, 28);
});

test('applies only the active writer to a retained literal', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
function noop(){}
function writer(this:{read:typeof first}){this.read=installed}
export function active(){
 let obj={read:first,write:writer};const alias=obj;obj={read:later,write:writer};alias.write=noop;alias.write=writer;alias.write();return alias.read()
}
export function restored(){
 let obj={read:first,write:noop};const alias=obj;obj={read:later,write:noop};alias.write=writer;alias.write=noop;alias.write();return alias.read()
}
export function distinct(){
 let obj={read:first,write:writer};const alias=obj;obj={read:later,write:writer};alias.write=noop;alias.read=later;alias.write();return alias.read()
}
export function unknown(flag=false){
 let obj={read:first,write:noop};const alias=obj;obj={read:later,write:noop};if(flag)alias.write=writer;alias.write();return alias.read()
}
export function override(){
 let obj={read:first,write:writer};const alias=obj;obj={read:later,write:writer};alias.write();alias.read=later;return alias.read()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function writer(this:{read:typeof first})',
      '/** @this {{read:typeof first}} */\nfunction writer()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      ...['active', 'override'].map((caller) => fn + caller + ' -> ' + fn + 'writer'),
      ...['restored', 'distinct'].map((caller) => fn + caller + ' -> ' + fn + 'noop'),
      fn + 'active -> ' + fn + 'installed',
      fn + 'restored -> ' + fn + 'first',
      ...['distinct', 'override'].map((caller) => fn + caller + ' -> ' + fn + 'later'),
    ];
  });
  await assertCachedValues(files, expected, 58);
});

test('does not execute an earlier callback after another writer replaces it', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
function noop(){}
function writer(this:{read:typeof first}){this.read=installed}
function restore(this:{write:typeof noop}){this.write=writer}
function decoy(this:{read:typeof first}){this.read=later}
export function changed(){
 let obj={read:first,write:noop,init:restore};const alias=obj;obj={read:later,write:noop,init:restore};alias.write=decoy;alias.init();alias.write();return alias.read()
}
export function reset(){
 let obj={read:first,write:noop,init:restore};const alias=obj;obj={read:later,write:noop,init:restore};alias.init();alias.write=noop;alias.write();return alias.read()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      /function (\w+)\(this:(\{[^}]+\})\)/g,
      '/** @this {$2} */\nfunction $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'changed -> ' + fn + 'restore',
      fn + 'changed -> ' + fn + 'writer',
      fn + 'changed -> ' + fn + 'installed',
      fn + 'reset -> ' + fn + 'restore',
      fn + 'reset -> ' + fn + 'noop',
      fn + 'reset -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 34);
});

test('keeps a writer saved through local bindings tied to its original receiver slot', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
function noop(){}
function writer(this:{read:typeof first}){this.read=installed}
const next=writer
export function initial(){
 let obj={read:first,write:next};const alias=obj;obj={read:later,write:noop};alias.write();return alias.read()
}
export function second(){
 const follow=next;let obj={read:first,write:noop};const alias=obj;obj={read:later,write:noop};alias.write=follow;alias.write();return alias.read()
}
export function saved(){
 let current=writer;let obj={read:first,write:noop};const alias=obj;obj={read:later,write:noop};alias.write=current;current=noop;alias.write();return alias.read()
}
export function changed(){
 let current=noop;let obj={read:first,write:noop};const alias=obj;obj={read:later,write:noop};current=writer;alias.write=current;alias.write();return alias.read()
}
export function replaced(){
 let current=writer;let obj={read:first,write:noop};const alias=obj;obj={read:later,write:noop};current=noop;alias.write=current;alias.write();return alias.read()
}
export function conditional(flag=false){
 let current=noop;let obj={read:first,write:noop};const alias=obj;obj={read:later,write:noop};if(flag)current=writer;alias.write=current;alias.write();return alias.read()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function writer(this:{read:typeof first})',
      '/** @this {{read:typeof first}} */\nfunction writer()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    const called = ['initial', 'second', 'saved', 'changed'];
    return [
      ...called.map((caller) => fn + caller + ' -> ' + fn + 'writer'),
      ...called.map((caller) => fn + caller + ' -> ' + fn + 'installed'),
      fn + 'replaced -> ' + fn + 'noop',
      fn + 'replaced -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 48);
});

test('withholds stale reads after a conditional writer or an unresolved alias chain', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
function noop(){}
function writer(this:{read:typeof first}){this.read=installed}
export function choice(flag=false){
 const current=flag?writer:noop
 let obj={read:first,write:noop};const alias=obj;obj={read:later,write:noop};alias.write=current;alias.write();return alias.read()
}
export function chain(flag=false){
 const current=flag?writer:noop,a=current,b=a,c=b,d=c,e=d,f=e,g=f,h=g,i=h
 let obj={read:first,write:noop};const alias=obj;obj={read:later,write:noop};alias.write=i;alias.write();return alias.read()
}
function change(this:{read:typeof first}){this.read=later}
export function twice(flag=false){
 const current=flag?change:noop
 let obj={read:first,write:writer};const alias=obj;obj={read:later,write:noop};alias.write();alias.write=current;alias.write();return alias.read()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      /function (writer|change)\(this:(\{[^}]+\})\)/g,
      '/** @this {$2} */\nfunction $1()',
    ),
  };
  await assertCachedValues(
    files,
    Object.keys(files).map((file) => 'Function:' + file + ':twice -> Function:' + file + ':writer'),
    28,
  );
});

test('resolves computed calls at each private allocation after reassignment', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
const key='read'
export function before(){
 let obj={read:first};const alias=obj;obj.read=installed;const value=obj[key]();obj={read:later};return value
}
export function after(){
 let obj={read:first};const alias=obj;obj[key]=installed;obj={read:later};return obj[key]()+alias[key]()
}
export function shadow(){
 let obj={read:first,keep:later};const alias=obj;obj={read:later,keep:first};const key='keep';return obj[key]()
}
export function unknown(flag=false){
 let obj={read:first,keep:later};const alias=obj;obj={read:later,keep:first};const member=flag?'read':'keep';return obj[member]()
}
export function branch(flag=false){
 let obj={read:first};const alias=obj;obj={read:later};if(flag)obj.read=installed;return obj[key]()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'before -> ' + fn + 'installed',
      fn + 'after -> ' + fn + 'later',
      fn + 'after -> ' + fn + 'installed',
      fn + 'shadow -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 34);
});

test('preserves a copied computed callback across later writes to either receiver', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
const key='read'
export function early(){
 let obj={read:first};const alias=obj;obj[key]=installed;const held=obj[key];obj={read:later};return held()
}
export function late(){
 let obj={read:first};const alias=obj;obj={read:later};obj.read=installed;const held=obj[key];obj[key]=first;return held()
}
export function previous(){
 let obj={read:first};const alias=obj;obj={read:later};const held=alias[key];alias.read=installed;return held()
}
export function branch(flag=false){
 let obj={read:first};const alias=obj;obj={read:later};if(flag)obj.read=installed;const held=obj[key];return held()
}
export function unknown(flag=false){
 let obj={read:first,keep:later};const alias=obj;obj={read:later,keep:first};const member=flag?'read':'keep';const held=obj[member];return held()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'early -> ' + fn + 'installed',
      fn + 'late -> ' + fn + 'installed',
      fn + 'previous -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 34);
});

test('orders a computed writer and read on the same retained allocation', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
function noop(){}
function writer(this:{read:typeof first}){this.read=installed}
const run='write',view='read'
export function after(){
 let obj={read:first,write:noop};const alias=obj;obj={read:later,write:noop};obj.write=writer;obj[run]();return obj[view]()+alias[view]()
}
export function retained(){
 let obj={read:first,write:noop};const alias=obj;obj={read:later,write:noop};alias[run]=writer;alias[run]();return alias[view]()+obj[view]()
}
export function uncertain(flag=false){
 let obj={read:first,write:noop};const alias=obj;obj={read:later,write:noop};if(flag)alias.write=writer;alias[run]();return alias[view]()+obj[view]()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function writer(this:{read:typeof first})',
      '/** @this {{read:typeof first}} */\nfunction writer()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      ...['after', 'retained'].map((caller) => fn + caller + ' -> ' + fn + 'writer'),
      ...['after', 'retained'].map((caller) => fn + caller + ' -> ' + fn + 'installed'),
      fn + 'after -> ' + fn + 'first',
      fn + 'retained -> ' + fn + 'later',
      fn + 'uncertain -> ' + fn + 'later',
    ];
  });
  await assertCachedValues(files, expected, 32);
});

test('limits a possible indexed store to its proven key and allocation', async () => {
  const source = `function first(){return 1}
function later(){return 2}
function installed(){return 3}
const key='read', other='keep'
export function old(flag=false){
 let obj={read:first,keep:later};const alias=obj;if(flag)obj[key]=installed;obj={read:later,keep:first};return alias[other]()+obj.keep()
}
export function fresh(flag=false){
 let obj={read:first,keep:later};const alias=obj;obj={read:later,keep:first};if(flag)obj[key]=installed;return obj[other]()+alias.keep()
}
export function unknown(flag=false,pick=false){
 let obj={read:first,keep:later};const alias=obj;obj={read:later,keep:first};const member=pick?key:other;if(flag)obj[member]=installed;return obj[other]()
}
export function shadow(flag=false){
 let obj={read:first,keep:later};const alias=obj;obj={read:later,keep:first};const key='keep';if(flag)alias[key]=installed;return alias[other]()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return ['old', 'fresh'].flatMap((caller) => [
      fn + caller + ' -> ' + fn + 'first',
      fn + caller + ' -> ' + fn + 'later',
    ]);
  });
  await assertCachedValues(files, expected, 40);
});

test('keeps a written function on its first receiver after an accessor replaces the binding', async () => {
  const source = `function before(){return 1}
function replacement(){return 2}
function other(){return 3}
const key='go'
export function earlier(){
 let box={go:before};const alias=box;box.go=replacement;box={get go(){return other},set go(v){}};return alias.go()
}
export function later(){
 let box={go:before};const alias=box;box={get go(){return other},set go(v){}};alias[key]=replacement;return alias[key]()
}
export function saved(){
 let box={go:before};const alias=box;box[key]=replacement;box={get go(){return other},set go(v){}};const held=alias[key];alias.go=other;return held()
}
export function possible(flag=false){
 let box={go:before};const alias=box;if(flag)box.go=replacement;box={get go(){return other},set go(v){}};return alias.go()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return ['earlier', 'later', 'saved'].map((caller) => fn + caller + ' -> ' + fn + 'replacement');
  });
  await assertCachedValues(files, expected, 18);
});

test('separates a replaced accessor and its setter from a saved data field', async () => {
  const source = `function before(){return 1}
function replacement(){return 2}
function other(){return 3}
export function settled(){
 let box={go:before};const alias=box;box.go=replacement;box={get go(){return other},set go(v){}};box.go=before;return alias.go()
}
export function uncertain(flag=false){
 let box={go:before};const alias=box;box.go=replacement;box={get go(){return flag?before:other},set go(v){}};return box.go()
}
export function changing(flag=false){
 let box={go:before};const alias=box;box={get go(){return other},set go(v){}};if(flag)alias.go=replacement;return alias.go()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).map(
    (file) => 'Function:' + file + ':settled -> Function:' + file + ':replacement',
  );
  await assertCachedValues(files, expected, 14);
});

test('does not carry private data through a getter or a possible setter effect', async () => {
  const source = `function initial(){return 1}
function installed(){return 2}
export function original(){
 let box={go:initial};const alias=box;box={get go(){return Math.random},set go(v){}};return alias.go()+box.go()
}
export function held(){
 let box={go:initial};const alias=box;box.go=installed;box={get go(){return Math.random},set go(v){}};const copy=box.go;return copy()
}
export function possible(flag=false){
 let box={go:initial};const alias=box;box.go=installed;box={get go(){return Math.random},set go(v){if(flag)alias.go=initial}};box.go=installed;return alias.go()
}
export function getter(flag=false){
 let box={go:initial};const alias=box;box.go=installed;box={get go(){if(flag)alias.go=initial;return Math.random},set go(v){}};void box.go;return alias.go()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).map(
    (file) => 'Function:' + file + ':original -> Function:' + file + ':initial',
  );
  await assertCachedValues(files, expected, 20);
});

test('uses a definite data write after a possible store to the retained key', async () => {
  const source = `function initial(){return 1}
function definite(){return 2}
function possible(){return 3}
const key='go'
export function old(flag=false){
 let box={go:initial};const alias=box;if(flag)box.go=possible;box={go:possible};alias.go=definite;return alias.go()
}
export function fresh(flag=false){
 let box={go:initial};const alias=box;box={go:possible};if(flag)box[key]=initial;box.go=definite;const held=box[key];return held()
}
export function restored(flag=false){
 let box={go:initial};const alias=box;if(flag)alias.go=possible;box={go:initial};alias.go=definite;if(flag)alias.go=possible;alias[key]=initial;return alias.go()
}
export function ambiguous(flag=false){
 let box={go:initial};const alias=box;if(flag)box.go=possible;box.go=definite;box={go:possible};if(flag)alias[key]=possible;return alias.go()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'old -> ' + fn + 'definite',
      fn + 'fresh -> ' + fn + 'definite',
      fn + 'restored -> ' + fn + 'initial',
    ];
  });
  await assertCachedValues(files, expected, 38);
});

test('keeps the callback at the read when writes alternate between definite and possible', async () => {
  const source = `function initial(){return 1}
function definite(){return 2}
function possible(){return 3}
export function ordered(flag=false){
 let box={go:initial};const alias=box;if(flag)box.go=possible;box.go=definite;const first=alias.go;if(flag)alias.go=initial;const middle=alias.go;box={go:initial};alias.go=possible;const last=alias.go;return first()+middle()+last()
}
export function external(flag=false){
 let box={go:initial};const alias=box;function deferred(){alias.go=possible}box={go:possible};alias.go=definite;if(flag)deferred();const held=alias.go;return held()
}
export function unknown(flag=false){
 let box={go:initial,other:possible};const alias=box;if(flag)box.go=possible;box.go=definite;box={go:initial,other:possible};const key=flag?'go':'other';alias[key]=initial;return alias.go()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'ordered -> ' + fn + 'definite',
      fn + 'ordered -> ' + fn + 'possible',
      fn + 'external -> ' + fn + 'external.deferred@7:38',
    ];
  });
  await assertCachedValues(files, expected, 34);
});

test('copies a private field into the replacement at the initializer position', async () => {
  const source = `function first(){return 1}
function installed(){return 2}
function decoy(){return 3}
const key='go'
export function direct(){
 let box={go:first,other:decoy};const old=box;box.go=installed;box={go:old.go,other:first};old.go=decoy;return box.go()+old.go()
}
export function saved(){
 let box={go:first};const old=box;old.go=installed;box={go:(box[key])};old.go=decoy;const held=box.go;box.go=first;return held()
}
export function other(){
 let box={go:first,other:decoy};const old=box;old.go=installed;box={go:old.other,other:first};const held=box[key];return held()
}
export function earlier(){
 let box={go:first};const old=box;box={go:old.go};old.go=installed;return box[key]()
}
export function later(){
 let box={go:first};const old=box;old.go=installed;box={go:old.go};box.go=decoy;const held=box.go;return held()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'direct -> ' + fn + 'installed',
      fn + 'direct -> ' + fn + 'decoy',
      fn + 'saved -> ' + fn + 'installed',
      fn + 'other -> ' + fn + 'decoy',
      fn + 'earlier -> ' + fn + 'first',
      fn + 'later -> ' + fn + 'decoy',
    ];
  });
  await assertCachedValues(files, expected, 36);
});

test('does not reuse a previous callback for an unrelated or ambiguous copied field', async () => {
  const source = `function first(){return 1}
function installed(){return 2}
function decoy(){return 3}
export function unrelated(){
 let box={go:first};const old=box;box.go=installed;const peer={go:Math.random};box={go:peer.go};const held=box.go;return held()
}
export function conditional(flag=false){
 let box={go:first};const old=box;if(flag)box.go=installed;box={go:old.go};old.go=decoy;return box.go()+old.go()
}
export function unknown(flag=false){
 let box={go:first,other:decoy};const old=box;box.go=installed;const key=flag?'go':'other';box={go:old[key],other:first};const held=box.go;return held()
}
export function hidden(flag=false){
 let box={go:first};const old=box;box.go=installed;box={go:old.go};if(flag)box.go=decoy;return box.go()
}`;
  const files = { 'plain.js': source, 'typed.ts': source };
  const expected = Object.keys(files).map(
    (file) => 'Function:' + file + ':conditional -> Function:' + file + ':decoy',
  );
  await assertCachedValues(files, expected, 24);
});

test('preserves the source declaration of a transferred import behind same-name decoys', async () => {
  const files: Record<string, string> = {};
  const expected: string[] = [];
  for (const ext of ['ts', 'js']) {
    const lib = 'source-' + ext + '.' + ext;
    const app = 'use-' + ext + '.' + ext;
    files[lib] = `export function first(){return 1}
export function chosen(){return 2}
export function peer(){return 3}`;
    files[app] = `import {first,chosen as install,peer as other} from './source-${ext}.js'
function chosen(){return 4}
function peer(){return 5}
export function declared(){
 let box={go:first};const old=box;box.go=install;box={go:old.go};old.go=first;const held=box.go;return held()
}
export function sibling(){
 let box={go:first,keep:other};const old=box;box.go=install;box={go:old.keep,keep:first};return box.go()
}`;
    expected.push(
      'Function:' + app + ':declared -> Function:' + lib + ':chosen',
      'Function:' + app + ':sibling -> Function:' + lib + ':peer',
    );
  }
  await assertCachedValues(files, expected, 14);
});

test('checks the receiver effect at a private field transfer', async () => {
  const source = `function initial(){return 1}
function actual(){return 2}
function spare(){return 3}
function install(this:{go:typeof initial}){this.go=actual}
export function after(){
 let box={go:initial,install};const old=box;box={go:old.go,install};old.install();return box.go()
}
export function conditional(flag=false){
 let box={go:initial,install};const old=box;if(flag)old.install();box={go:old.go,install};const held=box.go;return held()
}
export function sibling(){
 let box={go:initial,extra:spare,install};const old=box;old.install();box={go:old.extra,extra:initial,install};return box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function install(this:{go:typeof initial})',
      '/** @this {{go:typeof initial}} */\nfunction install()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      ...['after', 'conditional', 'sibling'].map((caller) => fn + caller + ' -> ' + fn + 'install'),
      fn + 'after -> ' + fn + 'initial',
      fn + 'sibling -> ' + fn + 'spare',
    ];
  });
  await assertCachedValues(files, expected, 24);
});

test('tracks only proven writes before a private field transfer', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
function install(this:{go:typeof first}){this.go=actual}
export function changed(){
 let box={go:first,install};const old=box;old.install();box={go:old.go,install};return box.go()
}
export function saved(){
 let box={go:first,install};const old=box;old.go=spare;box.install();box={go:box.go,install};const held=box.go;return held()
}
export function later(){
 let box={go:first,install};const old=box;old.install();old.go=spare;box={go:old.go,install};return box.go()
}
export function shadow(){
 function actual(){return 4}
 let box={go:first,install};const old=box;old.install();box={go:old.go,install};return box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function install(this:{go:typeof first})',
      '/** @this {{go:typeof first}} */\nfunction install()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      ...['changed', 'saved', 'later', 'shadow'].map(
        (caller) => fn + caller + ' -> ' + fn + 'install',
      ),
      fn + 'changed -> ' + fn + 'actual',
      fn + 'saved -> ' + fn + 'actual',
      fn + 'later -> ' + fn + 'spare',
    ];
  });
  await assertCachedValues(files, expected, 30);
});

test('binds a named delegate only through a proved literal invocation', async () => {
  const files: Record<string, string> = {};
  for (const file of ['typed.ts', 'plain.js']) {
    const method = (name: string, shape: string) =>
      file === 'plain.js'
        ? `/** @this {{${shape}}} */ function ${name}()`
        : `function ${name}(this:{${shape}})`;
    files[file] = `function first(){return 1}
function actual(){return 2}
${method('install', 'go:typeof first')}{this.go=actual}
${method('via', 'go:typeof first,install:typeof install')}{this.install()}
${method('forward', 'install:typeof first')}{return this.install()}
${method('guarded', 'install:typeof actual')}{return this.install()}
export function delegated(){
 let box={go:first,install,via};const old=box;old.via()
 box={go:old.go,install,via}
 return box
}
export function fresh(){const box={install:actual,forward};return box.forward()}
export function changed(flag=false){const box={install:actual,guarded};box.install=flag?first:actual;return box.guarded()}
${method('copied', 'install:typeof first')}{return this.install()}
export function alias(){const box={install:first,copied};const old=box;return old.copied()}`;
  }
  const sites = await choiceSignatures(files);
  const expected: string[] = [];
  for (const file of Object.keys(files)) {
    const fn = 'Function:' + file + ':';
    const declarations =
      file === 'plain.js'
        ? ['3:33', '1:0', '2:0', '4:56', '5:38', '6:39', '1:0', '14:38']
        : ['3:0', '1:0', '2:0', '4:0', '5:0', '6:0', '1:0', '14:0'];
    // The signature selects first for forward, but the object stores actual.
    // The guard names actual and can call either value after a write.
    assert.deepEqual(
      sites.filter((site) => site.file === file).map((site) => site.target),
      declarations.map((at) => file + '#' + at),
    );
    expected.push(
      fn + 'delegated -> ' + fn + 'via',
      fn + 'via -> ' + fn + 'install',
      fn + 'fresh -> Property:' + file + ':fresh.forward@11:50',
      fn + 'fresh -> ' + fn + 'forward',
      fn + 'forward -> ' + fn + 'actual',
      fn + 'changed -> ' + fn + 'guarded',
      fn + 'alias -> Property:' + file + ':alias.copied@14:49',
      fn + 'alias -> ' + fn + 'copied',
      fn + 'copied -> ' + fn + 'first',
    );
  }
  await assertCachedCalls(files, expected);
});

test('does not freeze the first field across an indirect writer', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function install(this:{go:typeof first}){this.go=actual}
function via(this:{go:typeof first}){const target=this;target.go=actual}
export function delegated(){
 let box={go:first,install,via};const old=box;old.via();box={go:old.go,install,via};const held=box.go;return held()
}
export function copied(){
 let box={go:first,install};const old=box;box={go:old.go,install:old.install};box.install();return box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source
      .replace(
        'function install(this:{go:typeof first})',
        '/** @this {{go:typeof first}} */\nfunction install()',
      )
      .replace(
        'function via(this:{go:typeof first})',
        '/** @this {{go:typeof first}} */\nfunction via()',
      ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'delegated -> ' + fn + 'via',
      fn + 'delegated -> ' + fn + 'actual',
      fn + 'copied -> ' + fn + 'install',
      fn + 'copied -> ' + fn + 'actual',
    ];
  });
  await assertCachedValues(files, expected, 18);
});

test('guards a field transfer before a hoisted receiver call can run', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function install(this:{go:typeof first}){this.go=actual}
export function prior(flag=false){
 let box={go:first,install};const old=box;
 if(flag)change()
 box={go:old.go,install}
 function change(){old.install()}
 const held=box.go;return held()
}
export function later(flag=false){
 let box={go:first,install};const old=box;
 const change=()=>old.install()
 box={go:old.go,install}
 if(flag)change()
 return box.go()
}
export function alias(flag=false){
 let box={go:first,install};const old=box;
 const change=()=>old.install()
 const invoke=change
 box={go:old.go,install}
 if(flag)invoke()
 const held=box.go;return held()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function install(this:{go:typeof first})',
      '/** @this {{go:typeof first}} */ function install()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'prior.change@7:1 -> ' + fn + 'install',
      fn + 'later.change@12:1 -> ' + fn + 'install',
      fn + 'alias.change@19:1 -> ' + fn + 'install',
      fn + 'prior -> ' + fn + 'prior.change@7:1',
      fn + 'later -> ' + fn + 'later.change@12:1',
      fn + 'alias -> ' + fn + 'alias.change@19:1',
      fn + 'later -> ' + fn + 'first',
      fn + 'alias -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 20);
});

test('does not treat a deferred call on the source as a call on its saved copy', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function install(this:{go:typeof first}){this.go=actual}
export function source(flag=false){
 let box={go:first,install};const old=box;
 const change=()=>box.install()
 box={go:old.go,install}
 if(flag)change()
 return box.go()
}
export function saved(flag=false){
 let box={go:first,install};const old=box;
 const change=()=>box.install()
 box={go:old.go,install}
 if(flag)change()
 return old.go()
}
export function early(flag=false){
 let box={go:first,install};const old=box;
 const change=()=>old.install()
 const invoke=change
 if(flag)invoke()
 box={go:old.go,install}
 return box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function install(this:{go:typeof first})',
      '/** @this {{go:typeof first}} */ function install()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'source.change@5:1 -> ' + fn + 'install',
      fn + 'saved.change@12:1 -> ' + fn + 'install',
      fn + 'early.change@19:1 -> ' + fn + 'install',
      fn + 'source -> ' + fn + 'source.change@5:1',
      fn + 'saved -> ' + fn + 'saved.change@12:1',
      fn + 'early -> ' + fn + 'early.change@19:1',
      fn + 'saved -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 20);
});

test('bounds a saved field by the earliest possible closure read', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function install(this:{go:typeof first}){this.go=actual}
export function unused(){
 let box={go:first,install};const old=box;
 box={go:old.go,install}
 function change(){old.install()}
 return box.go()
}
export function after(flag=false){
 let box={go:first};const old=box;
 const change=()=>{old.go=actual}
 box={go:old.go}
 if(flag)change()
 const held=box.go;return held()
}
export function conditional(flag=false){
 let box={go:first};const old=box;
 const change=()=>{old.go=actual}
 const invoke=change
 if(flag)invoke()
 box={go:old.go}
 return box.go()
}
export function separate(flag=false){
 let box={go:first,install};const old=box;
 box={go:old.go,install}
 function change(){old.install()}
 return flag?box.go():0
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function install(this:{go:typeof first})',
      '/** @this {{go:typeof first}} */ function install()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'unused.change@6:1 -> ' + fn + 'install',
      fn + 'after -> ' + fn + 'after.change@11:1',
      fn + 'conditional -> ' + fn + 'conditional.change@18:1',
      fn + 'separate.change@27:1 -> ' + fn + 'install',
      fn + 'separate -> ' + fn + 'first',
      fn + 'unused -> ' + fn + 'first',
      fn + 'after -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 22);
});

test('distinguishes a closure-local copy from the declaration that it retains', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function install(this:{go:typeof first}){this.go=actual}
export function before(flag=false){
 let box={go:first,install};const old=box;
 const run=()=>{const local=old;local.install()}
 if(flag)run()
 box={go:old.go,install}
 return box.go()
}
export function after(flag=false){
 let box={go:first,install};const old=box;
 const run=()=>{const local=old;local.install()}
 box={go:old.go,install}
 if(flag)run()
 const held=box.go;return held()
}
export function shadow(){
 let box={go:first,install};const old=box;
 const run=()=>{const box=old;box.install()}
 box={go:old.go,install};run();return box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function install(this:{go:typeof first})',
      '/** @this {{go:typeof first}} */ function install()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'before -> ' + fn + 'before.run@5:1',
      fn + 'before.run@5:1 -> ' + fn + 'install',
      fn + 'after -> ' + fn + 'after.run@12:1',
      fn + 'after.run@12:1 -> ' + fn + 'install',
      fn + 'after -> ' + fn + 'first',
      fn + 'shadow -> ' + fn + 'shadow.run@19:1',
      fn + 'shadow.run@19:1 -> ' + fn + 'install',
      fn + 'shadow -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 20);
});

test('orders a definite closure store at its call on a rebound receiver', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function direct(){
 let box={go:first};const old=box;
 const run=()=>{box.go=actual}
 box={go:old.go};run();return box.go()
}
export function saved(){
 let box={go:first};const old=box;
 const run=()=>{box.go=actual}
 box={go:old.go};const initial=box.go;run();const held=box.go;return initial()+held()+old.go()
}
export function conditional(flag=false){
 let box={go:first};const old=box;
 const run=()=>{box.go=actual}
 box={go:old.go};if(flag)run();return box.go()
}
export function shadow(flag=false){
 let box={go:first};const old=box;
 const run=()=>{const actual=spare;box.go=actual}
 box={go:old.go};if(flag)run();return box.go()
}`;
  const files = { 'typed.ts': source, 'plain.js': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'direct -> ' + fn + 'direct.run@5:1',
      fn + 'saved -> ' + fn + 'saved.run@10:1',
      fn + 'conditional -> ' + fn + 'conditional.run@15:1',
      fn + 'shadow -> ' + fn + 'shadow.run@20:1',
      fn + 'direct -> ' + fn + 'actual',
      fn + 'saved -> ' + fn + 'first',
      fn + 'saved -> ' + fn + 'actual',
      fn + 'saved -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 14);
});

test('applies a direct closure call to its active receiver only', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function install(this:{go:typeof first}){this.go=actual}
export function direct(){
 let box={go:first,install};const old=box;
 const run=()=>box.install()
 box={go:old.go,install};run();return box.go()
}
export function throughAlias(){
 let box={go:first,install};const old=box;
 const run=()=>box.install()
 const alias=run
 box={go:old.go,install};alias();const held=box.go;return held()+old.go()
}
export function conditional(flag=false){
 let box={go:first,install};const old=box;
 const run=()=>box.install()
 box={go:old.go,install};if(flag)run();return box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function install(this:{go:typeof first})',
      '/** @this {{go:typeof first}} */ function install()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'direct -> ' + fn + 'direct.run@5:1',
      fn + 'direct.run@5:1 -> ' + fn + 'install',
      fn + 'throughAlias -> ' + fn + 'throughAlias.run@10:1',
      fn + 'throughAlias.run@10:1 -> ' + fn + 'install',
      fn + 'conditional -> ' + fn + 'conditional.run@16:1',
      fn + 'conditional.run@16:1 -> ' + fn + 'install',
      fn + 'direct -> ' + fn + 'actual',
      fn + 'throughAlias -> ' + fn + 'first',
      fn + 'throughAlias -> ' + fn + 'actual',
    ];
  });
  await assertCachedValues(files, expected, 20);
});

test('compares a closure call with prior stores to the writer and to its result', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
function install(this:{go:typeof first}){this.go=actual}
function patch(this:{go:typeof first}){this.go=spare}
function opaque(this:{go:typeof first}){const ref=this;ref.go=spare}
export function assigned(){
 let box={go:first,install};const old=box;
 const call=()=>box.install()
 box={go:old.go,install};box.go=spare;call();const held=box.go;return held()
}
export function guarded(flag=false){
 let box={go:first,install};const old=box;
 const run=()=>{box.install=patch}
 const call=()=>box.install()
 box={go:old.go,install};if(flag)run();call();return box.go()
}
export function replaced(){
 let box={go:first,install};const old=box;
 const call=()=>box.install()
 box={go:old.go,install};box.install=opaque;call();return box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:\{go:typeof first\}\)/g,
      '/** @this {{go:typeof first}} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'assigned -> ' + fn + 'assigned.call@8:1',
      fn + 'assigned.call@8:1 -> ' + fn + 'install',
      fn + 'assigned -> ' + fn + 'actual',
      fn + 'guarded -> ' + fn + 'guarded.run@13:1',
      fn + 'guarded -> ' + fn + 'guarded.call@14:1',
      fn + 'replaced -> ' + fn + 'replaced.call@19:1',
      fn + 'replaced.call@19:1 -> ' + fn + 'opaque',
      fn + 'replaced -> ' + fn + 'spare',
    ];
  });
  await assertCachedValues(files, expected, 30);
});

test('uses the writer installed when a closure runs and preserves the following store', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
function install(this:{go:typeof first}){this.go=actual}
function patch(this:{go:typeof first}){this.go=spare}
export function earlier(){
 let box={go:first,install};const old=box;
 const call=()=>box.install()
 box={go:old.go,install};call();box.install=patch;const held=box.go;return held()
}
export function later(){
 let box={go:first,install};const old=box;
 const call=()=>box.install()
 box={go:old.go,install};box.install=patch;call();box.go=actual;const held=box.go;return held()+box.go()
}
export function installed(){
 let box={go:first,install};const old=box;
 const run=()=>{box.install=patch}
 const call=()=>box.install()
 box={go:old.go,install};run();call();const held=box.go;return held()+box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:\{go:typeof first\}\)/g,
      '/** @this {{go:typeof first}} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'earlier -> ' + fn + 'earlier.call@7:1',
      fn + 'earlier.call@7:1 -> ' + fn + 'install',
      fn + 'earlier -> ' + fn + 'actual',
      fn + 'later -> ' + fn + 'later.call@12:1',
      fn + 'later.call@12:1 -> ' + fn + 'patch',
      fn + 'later -> ' + fn + 'actual',
      fn + 'later -> ' + fn + 'actual',
      fn + 'installed -> ' + fn + 'installed.run@17:1',
      fn + 'installed -> ' + fn + 'installed.call@18:1',
      fn + 'installed.call@18:1 -> ' + fn + 'patch',
      fn + 'installed -> ' + fn + 'spare',
      fn + 'installed -> ' + fn + 'spare',
    ];
  });
  await assertCachedValues(files, expected, 30);
});

test('orders direct writes and calls on a transferred receiver by executed position', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
function install(this:{go:typeof first}){this.go=actual}
function patch(this:{go:typeof first}){this.go=spare}
function opaque(this:{go:typeof first}){const ref=this;ref.go=spare}
export function assigned(){
 let box={go:first,install};const old=box;box={go:old.go,install}
 box.go=spare;box.install();const held=box.go;return held()+box.go()
}
export function fresh(){
 let box={go:first,install};const old=box;box={go:old.go,install}
 box.install=patch;box.install();const held=box.go;return held()
}
export function before(){
 let box={go:first,install};const old=box;old.install=patch;old.install()
 box={go:old.go,install};return box.go()
}
export function replaced(){
 let box={go:first,install};const old=box;box={go:old.go,install}
 box.install=opaque;box.install();const held=box.go;return held()+box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:\{go:typeof first\}\)/g,
      '/** @this {{go:typeof first}} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'assigned -> ' + fn + 'install',
      fn + 'assigned -> ' + fn + 'actual',
      fn + 'assigned -> ' + fn + 'actual',
      fn + 'fresh -> ' + fn + 'patch',
      fn + 'fresh -> ' + fn + 'spare',
      fn + 'before -> ' + fn + 'patch',
      fn + 'before -> ' + fn + 'spare',
      fn + 'replaced -> ' + fn + 'opaque',
      fn + 'replaced -> ' + fn + 'spare',
      fn + 'replaced -> ' + fn + 'spare',
    ];
  });
  await assertCachedValues(files, expected, 38);
});

test('captures a definite closure write when copying a field to a new receiver', async () => {
  const source = `function first(){ return 1 }
function actual(){ return 2 }
function spare(){ return 3 }
export function saved(){
 let box={go:first};const old=box;
 const run=()=>{old.go=actual}
 const invoke=run;invoke();box={go:old.go};old.go=spare;return box.go()+old.go()
}
export function original(){
 let box={go:first};const old=box;
 const run=()=>{box.go=actual}
 run();box={go:box.go};const held=box.go;return held()
}
export function early(){
 let box={go:first};const old=box;
 old.go=spare;run();box={go:old.go};return box.go()
 function run(){old.go=actual}
}
export function late(){
 let box={go:first};const old=box;
 run();old.go=spare;box={go:old.go};return box.go()
 function run(){old.go=actual}
}
export function possible(flag=false){
 let box={go:first};const old=box;
 const run=()=>{old.go=actual}
 if(flag)run();box={go:old.go};return box.go()
}`;
  const files = { 'typed.ts': source, 'plain.js': source };
  // The signature still names first. The last store before the field read
  // determines which function is actually copied, even for a hoisted call.
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'saved -> ' + fn + 'saved.run@5:1',
      fn + 'saved -> ' + fn + 'actual',
      fn + 'saved -> ' + fn + 'spare',
      fn + 'original -> ' + fn + 'original.run@10:1',
      fn + 'original -> ' + fn + 'actual',
      fn + 'early -> ' + fn + 'early.run@16:1',
      fn + 'early -> ' + fn + 'actual',
      fn + 'late -> ' + fn + 'late.run@21:1',
      fn + 'late -> ' + fn + 'spare',
      fn + 'possible -> ' + fn + 'possible.run@25:1',
    ];
  });
  await assertCachedValues(files, expected, 26);
});

test('keeps a captured receiver and key in their own scopes during a store', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
const key='go'
export function keyed(){
 let box={go:first,other:spare};const old=box;
 const run=()=>{old[key]=actual}
 run();box={go:old[key],other:old.other};return box.go()+box.other()
}
export function mixed(flag=false){
 let box={go:first,other:spare};const old=box;
 const k=flag?key:'other';const run=()=>{old[k]=actual}
 run();box={go:old.go,other:old.other};return box.go()+box.other()
}
export function shadowed(flag=false){
 let box={go:first};const old=box;
 const run=()=>{const actual=spare;old.go=actual}
 if(flag)run();box={go:old.go};return box.go()
}
export function mutable(flag=false){
 let box={go:first};const old=box;
 let value=actual;const run=()=>{old.go=value}
 if(flag)value=spare;run();box={go:old.go};return box.go()
}`;
  const files = { 'typed.ts': source, 'plain.js': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'keyed -> ' + fn + 'keyed.run@6:1',
      fn + 'keyed -> ' + fn + 'actual',
      fn + 'keyed -> ' + fn + 'spare',
      fn + 'mixed -> ' + fn + 'mixed.run@11:26',
      fn + 'shadowed -> ' + fn + 'shadowed.run@16:1',
      fn + 'mutable -> ' + fn + 'mutable.run@21:18',
    ];
  });
  await assertCachedValues(files, expected, 16);
});

test('tracks only lexical const aliases of an invoked writer without unrelated key lookups', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function chain(){
 let box={go:first};const old=box;
 const run=()=>{old.go=actual}
 const invoke=run;const use=invoke;use();box={go:old.go};return box.go()
}
export function hidden(){
 let box={go:first};const old=box;
 const run=()=>{old.go=actual}
 const invoke=run;{const invoke=spare;invoke()}
 box={go:old.go};return box.go()
}
export function possible(flag=false){
 let box={go:first};const old=box;
 const run=()=>{old.go=actual}
 const invoke=run;if(flag)invoke();box={go:old.go};return box.go()
}
export function mutable(flag=false){
 let box={go:first};const old=box;
 const run=()=>{old.go=actual}
 let invoke=run;if(flag)invoke=spare;invoke();box={go:old.go};return box.go()
}`;
  const files = { 'typed.ts': source, 'plain.js': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'chain -> ' + fn + 'chain.run@5:1',
      fn + 'chain -> ' + fn + 'actual',
      fn + 'hidden -> ' + fn + 'spare',
      fn + 'hidden -> ' + fn + 'first',
      fn + 'possible -> ' + fn + 'possible.run@16:1',
      // Both assignments can reach invoke(). Neither establishes the
      // later box.go() target on every path.
      fn + 'mutable -> ' + fn + 'mutable.run@21:1',
      fn + 'mutable -> ' + fn + 'spare',
    ];
  });
  await assertCachedValues(files, expected, 16);
});

test('applies a single receiver write before a saved member is copied by a hoisted call', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
function install(this:{go:typeof first}){this.go=actual}
export function earlier(){
 let box={go:first,install};const old=box;old.go=spare;run()
 box={go:old.go,install};return box.go()
 function run(){old.install()}
}
export function later(){
 let box={go:first,install};const old=box;run();old.go=spare
 box={go:old.go,install};const held=box.go;return held()
 function run(){old.install()}
}
export function called(){
 let box={go:first,install};const old=box;
 const run=()=>old.install()
 const alias=run;alias();box={go:old.go,install};return box.go()
}
export function possible(flag=false){
 let box={go:first,install};const old=box;
 if(flag)run();box={go:old.go,install};return box.go()
 function run(){old.install()}
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function install(this:{go:typeof first})',
      '/** @this {{go:typeof first}} */ function install()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'earlier -> ' + fn + 'earlier.run@7:1',
      fn + 'earlier.run@7:1 -> ' + fn + 'install',
      fn + 'earlier -> ' + fn + 'actual',
      fn + 'later -> ' + fn + 'later.run@12:1',
      fn + 'later.run@12:1 -> ' + fn + 'install',
      fn + 'later -> ' + fn + 'spare',
      fn + 'called -> ' + fn + 'called.run@16:1',
      fn + 'called.run@16:1 -> ' + fn + 'install',
      fn + 'called -> ' + fn + 'actual',
      fn + 'possible -> ' + fn + 'possible.run@22:1',
      fn + 'possible.run@22:1 -> ' + fn + 'install',
    ];
  });
  await assertCachedValues(files, expected, 30);
});

test('selects the original receiver and effective writer across a captured call', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
function install(this:{go:typeof first}){this.go=actual}
function patch(this:{go:typeof first}){this.go=spare}
export function source(){
 let box={go:first,install};const old=box;run()
 box={go:box.go,install};return box.go()
 function run(){box.install()}
}
export function earlier(){
 let box={go:first,install};const old=box;old.install=patch;run()
 box={go:old.go,install};return box.go()
 function run(){old.install()}
}
export function later(){
 let box={go:first,install};const old=box;run();old.install=patch
 box={go:old.go,install};return box.go()
 function run(){old.install()}
}
export function uncertain(flag=false){
 let box={go:first,install};const old=box;
 if(flag)old.install=patch;run();box={go:old.go,install};return box.go()
 function run(){old.install()}
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:\{go:typeof first\}\)/g,
      '/** @this {{go:typeof first}} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'source -> ' + fn + 'source.run@8:1',
      fn + 'source.run@8:1 -> ' + fn + 'install',
      fn + 'source -> ' + fn + 'actual',
      fn + 'earlier -> ' + fn + 'earlier.run@13:1',
      fn + 'earlier.run@13:1 -> ' + fn + 'patch',
      fn + 'earlier -> ' + fn + 'spare',
      fn + 'later -> ' + fn + 'later.run@18:1',
      fn + 'later.run@18:1 -> ' + fn + 'install',
      fn + 'later -> ' + fn + 'actual',
      fn + 'uncertain -> ' + fn + 'uncertain.run@23:1',
    ];
  });
  await assertCachedValues(files, expected, 34);
});

test('keeps a captured replacement writer separate from its initial signature', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
function installed(this:{go:typeof first}){this.go=actual}
function patch(this:{go:typeof first}){this.go=spare}
function install(this:{patch:typeof patch}){this.patch=installed}
export function replaced(){
 let box={go:first,install,patch};const old=box
 run();old.patch();box={go:old.go,install,patch}
 function run(){old.install()}
}
export function same(){
 let box={go:first,install,patch};const old=box
 old.patch();run();box={go:old.go,install,patch}
 function run(){old.install()}
}
export function conditional(flag=false){
 let box={go:first,install,patch};const old=box
 if(flag)run();old.patch();box={go:old.go,install,patch}
 function run(){old.install()}
}
export function split(){
 let box={go:first,install,patch};const old=box
 old.patch();box={go:old.go,install,patch};run();old.patch();return box.go()
 function run(){old.install()}
}
export function hoisted(){
 let box={go:first,install,patch};const old=box
 box={go:old.go,install:old.install,patch}
 run();box.patch();return old.go()
 function run(){box.install()}
}
export function indexed(){
 const key='patch';let box={go:first,install,patch};const old=box
 box={go:old.go,install,patch};const call=run
 call();box[key]();return old.go()
 function run(){box.install()}
}
export function uncertain(flag=false){
 let box={go:first,install,patch};const old=box
 box={go:old.go,install,patch}
 if(flag)run();box.patch();return box.go()
 function run(){box.install()}
}
export function override(){
 let box={go:first,install,patch};const old=box
 box={go:old.go,install,patch}
 run();box.patch=patch;box.patch();return box.go()
 function run(){box.install()}
}
function revert(this:{patch:typeof patch}){this.patch=patch}
export function guarded(flag=false){
 let box={go:first,install,patch,revert};const old=box
 if(flag)run();old.patch();undo()
 box={go:old.go,install,patch,revert};return old.go()
 function run(){old.install()}
 function undo(){old.revert()}
}
export function before(){
 let box={go:first,install,patch,revert};const old=box
 old.patch();run();undo()
 box={go:old.go,install,patch,revert}
 function run(){old.install()}
 function undo(){old.revert()}
}
export function earlier(flag=false){
 let box={go:first,install,patch,revert};const old=box
 old.patch();if(flag)run()
 box={go:old.go,install,patch,revert};return old.go()
 function run(){old.install()}
}
export function twice(){
 let box={go:first,install,patch,revert};const old=box
 run();old.patch();undo();old.patch()
 box={go:old.go,install,patch,revert}
 function undo(){old.revert()}
 function run(){old.install()}
}
export function sibling(){
 let box={go:first,install,patch,revert};const old=box
 run();old.patch();old.revert()
 box={go:old.go,install,patch,revert};return old.go()
 function run(){old.install()}
}
export function again(){
 let box={go:first,install,patch,revert};const old=box
 old.install();old.patch();run();box={go:old.go,install,patch,revert}
 function run(){old.install()}
}
export function consistent(){
 let box={go:first,install,patch,revert};const old=box
 run();old.patch();run();box={go:old.go,install,patch,revert}
 function run(){old.revert()}
}
export function decoy(flag=false){
 const patch=installed
 let box={go:first,install,patch,revert};const old=box
 if(flag)run();old.patch();box={go:old.go,install,patch,revert}
 function run(){old.revert()}
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:(\{\w+:typeof \w+\})\)/g,
      '/** @this {$2} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    // TypeScript keeps the initial structural signature of patch. The
    // method body calls the callback installed on this specific object.
    return [
      fn + 'replaced -> ' + fn + 'replaced.run@9:1',
      fn + 'replaced.run@9:1 -> ' + fn + 'install',
      fn + 'replaced -> ' + fn + 'installed',
      fn + 'same -> ' + fn + 'same.run@14:1',
      fn + 'same.run@14:1 -> ' + fn + 'install',
      fn + 'same -> ' + fn + 'patch',
      fn + 'conditional -> ' + fn + 'conditional.run@19:1',
      fn + 'conditional.run@19:1 -> ' + fn + 'install',
      fn + 'split -> ' + fn + 'split.run@24:1',
      fn + 'split.run@24:1 -> ' + fn + 'install',
      fn + 'split -> ' + fn + 'patch',
      fn + 'split -> ' + fn + 'installed',
      fn + 'split -> ' + fn + 'spare',
      fn + 'hoisted -> ' + fn + 'hoisted.run@30:1',
      fn + 'hoisted.run@30:1 -> ' + fn + 'install',
      fn + 'hoisted -> ' + fn + 'installed',
      fn + 'hoisted -> ' + fn + 'first',
      fn + 'indexed -> ' + fn + 'indexed.run@36:1',
      fn + 'indexed.run@36:1 -> ' + fn + 'install',
      fn + 'indexed -> ' + fn + 'installed',
      fn + 'indexed -> ' + fn + 'first',
      fn + 'uncertain -> ' + fn + 'uncertain.run@42:1',
      fn + 'uncertain.run@42:1 -> ' + fn + 'install',
      fn + 'override -> ' + fn + 'override.run@48:1',
      fn + 'override.run@48:1 -> ' + fn + 'install',
      fn + 'override -> ' + fn + 'patch',
      fn + 'override -> ' + fn + 'spare',
      fn + 'guarded -> ' + fn + 'guarded.run@55:1',
      fn + 'guarded -> ' + fn + 'guarded.undo@56:1',
      fn + 'guarded.run@55:1 -> ' + fn + 'install',
      fn + 'guarded.undo@56:1 -> ' + fn + 'revert',
      fn + 'before -> ' + fn + 'before.run@62:1',
      fn + 'before -> ' + fn + 'before.undo@63:1',
      fn + 'before.run@62:1 -> ' + fn + 'install',
      fn + 'before.undo@63:1 -> ' + fn + 'revert',
      fn + 'before -> ' + fn + 'patch',
      fn + 'earlier -> ' + fn + 'earlier.run@69:1',
      fn + 'earlier.run@69:1 -> ' + fn + 'install',
      fn + 'earlier -> ' + fn + 'patch',
      fn + 'earlier -> ' + fn + 'spare',
      fn + 'twice -> ' + fn + 'twice.run@76:1',
      fn + 'twice -> ' + fn + 'twice.undo@75:1',
      fn + 'twice.run@76:1 -> ' + fn + 'install',
      fn + 'twice.undo@75:1 -> ' + fn + 'revert',
      fn + 'twice -> ' + fn + 'installed',
      fn + 'twice -> ' + fn + 'patch',
      fn + 'sibling -> ' + fn + 'sibling.run@82:1',
      fn + 'sibling.run@82:1 -> ' + fn + 'install',
      fn + 'sibling -> ' + fn + 'installed',
      fn + 'sibling -> ' + fn + 'revert',
      fn + 'sibling -> ' + fn + 'actual',
      fn + 'again -> ' + fn + 'again.run@87:1',
      fn + 'again.run@87:1 -> ' + fn + 'install',
      fn + 'again -> ' + fn + 'install',
      fn + 'again -> ' + fn + 'installed',
      fn + 'consistent -> ' + fn + 'consistent.run@92:1',
      fn + 'consistent.run@92:1 -> ' + fn + 'revert',
      fn + 'consistent -> ' + fn + 'patch',
      fn + 'decoy -> ' + fn + 'decoy.run@98:1',
      fn + 'decoy.run@98:1 -> ' + fn + 'revert',
    ];
  });
  await assertCachedValues(files, expected, 196);
});

test('copies exact callback values after disjoint writes on a retained receiver', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
function installed(this:{go:typeof first}){this.go=actual}
function patch(this:{go:typeof first}){this.go=spare}
function install(this:{patch:typeof patch}){this.patch=installed}
export function ordered(){
 let box={go:first,patch,install};const old=box
 old.install();old.patch();box={go:old.go,patch,install};return box.go()
}
export function reverse(){
 let box={go:first,patch,install};const old=box
 old.patch();old.install();box={go:old.go,patch,install};return box.go()
}
export function closure(){
 let box={go:first,patch,install};const old=box
 run();old.patch();box={go:old.go,patch,install};return box.go()
 function run(){old.install()}
}
export function indexed(){
 const key='go';let box={go:first,patch,install};const old=box
 old.install();old.patch();box={go:old[key],patch,install};return box.go()
}
export function overwritten(){
 let box={go:first,patch,install};const old=box
 old.install();old.patch();old.go=first;box={go:old.go,patch,install};return box.go()
}
export function optional(flag=false){
 let box={go:first,patch,install};const old=box
 if(flag)old.install();old.patch();box={go:old.go,patch,install};return box.go()
}
export function maybe(flag=false){
 let box={go:first,patch,install};const old=box
 old.install();if(flag)old.patch();box={go:old.go,patch,install};return box.go()
}
export function hidden(){
 const actual=spare
 let box={go:first,patch,install};const old=box
 old.install();old.patch();box={go:old.go,patch,install};return box.go()
}
function expose(obj={go:first}){obj.go=spare}
export function escaped(){
 let box={go:first,patch,install};const old=box
 old.install();old.patch();expose(old);box={go:old.go,patch,install};return box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:(\{\w+:typeof \w+\})\)/g,
      '/** @this {$2} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    // The declared go signature stays first. Its value depends on which
    // implementation of patch ran before the new initializer read it.
    return [
      fn + 'ordered -> ' + fn + 'install',
      fn + 'ordered -> ' + fn + 'installed',
      fn + 'ordered -> ' + fn + 'actual',
      fn + 'reverse -> ' + fn + 'patch',
      fn + 'reverse -> ' + fn + 'install',
      fn + 'reverse -> ' + fn + 'spare',
      fn + 'closure -> ' + fn + 'closure.run@17:1',
      fn + 'closure.run@17:1 -> ' + fn + 'install',
      fn + 'closure -> ' + fn + 'installed',
      fn + 'closure -> ' + fn + 'actual',
      fn + 'indexed -> ' + fn + 'install',
      fn + 'indexed -> ' + fn + 'installed',
      fn + 'indexed -> ' + fn + 'actual',
      fn + 'overwritten -> ' + fn + 'install',
      fn + 'overwritten -> ' + fn + 'installed',
      fn + 'overwritten -> ' + fn + 'first',
      fn + 'optional -> ' + fn + 'install',
      fn + 'maybe -> ' + fn + 'install',
      fn + 'maybe -> ' + fn + 'installed',
      fn + 'hidden -> ' + fn + 'install',
      fn + 'hidden -> ' + fn + 'installed',
      fn + 'escaped -> ' + fn + 'install',
      fn + 'escaped -> ' + fn + 'installed',
      fn + 'escaped -> ' + fn + 'expose',
    ];
  });
  await assertCachedValues(files, expected, 102);
});

test('invalidates only possible writer targets after a computed receiver call', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
function installed(this:{go:typeof first}){this.go=actual}
function patch(this:{go:typeof first}){this.go=spare}
function install(this:{patch:typeof patch}){this.patch=installed}
function revert(this:{patch:typeof patch}){this.patch=patch}
export function original(flag=false){
 const k=flag?'install':'revert';let box={go:first,install,patch,revert};const old=box
 old[k]();old.patch();box={go:old.go,install,patch,revert};return box.go()
}
export function replaced(flag=false){
 const k=flag?'install':'revert';let box={go:first,install,patch,revert};const old=box
 box={go:old.go,install,patch,revert};box[k]();box.patch();return old.go()
}
export function unrelated(flag=false){
 const k=flag?'install':'revert';let box={go:first,install,patch,revert,keep:actual};const old=box
 old[k]();old.keep();box={go:old.go,install,patch,revert,keep:actual};return old.keep()
}
export function exact(){
 const k='install';let box={go:first,install,patch,revert};const old=box
 old[k]();old.patch();box={go:old.go,install,patch,revert};return box.go()
}
export function earlier(flag=false){
 const k=flag?'install':'revert';let box={go:first,install,patch,revert};const old=box
 old.patch();old[k]();box={go:old.go,install,patch,revert}
}
export function restored(flag=false){
 const k=flag?'install':'revert';let box={go:first,install,patch,revert};const old=box
 old[k]();old.patch=patch;old.patch();box={go:old.go,install,patch,revert}
}
export function repeated(flag=false){
 const k=flag?'install':'revert';let box={go:first,install,patch,revert};const old=box
 old[k]();old.patch=patch;old[k]();old.patch();box={go:old.go,install,patch,revert}
}
export function peer(flag=false){
 const k=flag?'install':'revert';let box={go:first,install,patch,revert};const old=box
 box={go:old.go,install,patch,revert};old[k]();box.patch()
}
export function safe(flag=false){
 const k=flag?'install':'revert';let box={go:first,install,patch,revert,keep:actual};const old=box
 old[k]();old.patch();old.keep();box={go:old.go,install,patch,revert,keep:actual}
}
function sideways(this:{go:typeof first,keep?:typeof first}){this.keep=first}
function other(this:{patch:typeof patch}){this.patch=sideways}
export function unsafe(flag=false){
 const k=flag?'install':'revert';let box={go:first,install:other,patch,revert,keep:actual};const old=box
 old[k]();old.patch();old.keep();box={go:old.go,install:other,patch,revert,keep:actual}
}
export function between(flag=false){
 const k=flag?'install':'revert';let box={go:first,install,patch,revert};const old=box
 old[k]();old.go=first;old.patch();old.go();box={go:old.go,install,patch,revert}
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:(\{[^}]+\})\)/g,
      '/** @this {$2} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    // The initial signature of patch covers two distinct implementations.
    // Both are possible after a dynamic choice between install and revert.
    return [
      fn + 'replaced -> ' + fn + 'first',
      fn + 'unrelated -> ' + fn + 'actual',
      fn + 'unrelated -> ' + fn + 'actual',
      fn + 'exact -> ' + fn + 'install',
      fn + 'exact -> ' + fn + 'installed',
      fn + 'exact -> ' + fn + 'actual',
      fn + 'earlier -> ' + fn + 'patch',
      fn + 'restored -> ' + fn + 'patch',
      fn + 'peer -> ' + fn + 'patch',
      fn + 'safe -> ' + fn + 'actual',
    ];
  });
  await assertCachedValues(files, expected, 184);
});

test('keeps named property declarations separate from installed writer bodies', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
function installed(this:{go:typeof first}){this.go=active}
function patch(this:{go:typeof first}){this.go=spare}
function install(this:{patch:typeof patch}){this.patch=installed}
function revert(this:{patch:typeof patch}){this.patch=patch}
export function direct(){
 const box={go:first,install,patch}
 box.install();box.patch();return box.go()
}
export function computed(){
 const key='install';const box={go:first,install,patch};const copy=box
 copy[key]();copy.patch();return copy.go()
}
export function unchanged(){
 const box={go:first,install,patch}
 box.patch();box.install();return box.go()
}
export function ambiguous(flag=false){
 const key=flag?'install':'revert';const box={go:first,install,patch,revert}
 box[key]();box.patch();return box.go()
}
export function alias(flag=false){
 const key=flag?'install':'revert';const box={go:first,install,patch,revert,keep:active};const copy=box
 copy[key]();box.patch();return copy.keep()
}
export function branch(flag=false){
 const box={go:first,install,patch}
 if(flag)box.install();box.patch();return box.go()
}
export function shadow(){
 function installed(this:{go:typeof first}){this.go=spare}
 const box={go:first,install,patch}
 box.install();box.patch();return box.go()
}
function separate(this:{go:typeof first,keep?:typeof first}){this.keep=first}
function redirect(this:{patch:typeof patch}){this.patch=separate}
export function sideways(flag=false){
 const key=flag?'install':'revert';const box={go:first,install:redirect,patch,revert,keep:active}
 box[key]();box.patch();return box.keep()
}
export function known(){
 const box={go:first,install:redirect,patch,keep:active}
 box.install();box.patch();return box.keep()
}
export function later(){
 const box={go:first,install,patch}
 run();box.patch();return box.go()
 function run(){box.install()}
}
export function earlier(){
 const box={go:first,install,patch}
 box.patch();run();return box.go()
 function run(){box.install()}
}
export function unreachable(){
 const box={go:first,install,patch}
 if(false)box.install();box.patch();return box.go()
}
export function reset(flag=false){
 const key=flag?'install':'revert';const box={go:first,install,patch,revert}
 box[key]();box.revert();box.patch()
}
export function repeat(){
 const box={go:first,install:redirect,patch,keep:first}
 box.patch();box.install();box.patch()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:(\{[^}]+\})\)/g,
      '/** @this {$2} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    const property = 'Property:' + file + ':';
    // Callable properties stay on the literal. Only the installed function
    // executes. The original signature is shared by both possible bodies.
    return [
      fn + 'direct -> ' + property + 'direct.install@8:21',
      fn + 'direct -> ' + property + 'direct.patch@8:29',
      fn + 'direct -> ' + fn + 'install',
      fn + 'direct -> ' + fn + 'installed',
      fn + 'direct -> ' + fn + 'active',
      fn + 'computed -> ' + property + 'computed.install@12:41',
      fn + 'computed -> ' + property + 'computed.patch@12:49',
      fn + 'computed -> ' + fn + 'install',
      fn + 'computed -> ' + fn + 'installed',
      fn + 'computed -> ' + fn + 'active',
      fn + 'unchanged -> ' + property + 'unchanged.patch@16:29',
      fn + 'unchanged -> ' + property + 'unchanged.install@16:21',
      fn + 'unchanged -> ' + fn + 'patch',
      fn + 'unchanged -> ' + fn + 'install',
      fn + 'unchanged -> ' + fn + 'spare',
      fn + 'alias -> ' + fn + 'active',
      fn + 'branch -> ' + property + 'branch.install@28:21',
      fn + 'branch -> ' + property + 'branch.patch@28:29',
      fn + 'branch -> ' + fn + 'install',
      fn + 'shadow -> ' + property + 'shadow.install@33:21',
      fn + 'shadow -> ' + property + 'shadow.patch@33:29',
      fn + 'shadow -> ' + fn + 'install',
      fn + 'shadow -> ' + fn + 'installed',
      fn + 'shadow -> ' + fn + 'active',
      fn + 'known -> ' + property + 'known.install@43:21',
      fn + 'known -> ' + property + 'known.patch@43:38',
      fn + 'known -> ' + property + 'known.keep@43:44',
      fn + 'known -> ' + fn + 'redirect',
      fn + 'known -> ' + fn + 'separate',
      fn + 'known -> ' + fn + 'first',
      fn + 'later -> ' + fn + 'later.run@49:1',
      fn + 'later.run@49:1 -> ' + property + 'later.install@47:21',
      fn + 'later.run@49:1 -> ' + fn + 'install',
      fn + 'later -> ' + property + 'later.patch@47:29',
      fn + 'later -> ' + fn + 'installed',
      fn + 'later -> ' + fn + 'active',
      fn + 'earlier -> ' + property + 'earlier.patch@52:29',
      fn + 'earlier -> ' + fn + 'patch',
      fn + 'earlier -> ' + fn + 'earlier.run@54:1',
      fn + 'earlier.run@54:1 -> ' + property + 'earlier.install@52:21',
      fn + 'earlier.run@54:1 -> ' + fn + 'install',
      fn + 'earlier -> ' + fn + 'spare',
      fn + 'unreachable -> ' + property + 'unreachable.install@57:21',
      fn + 'unreachable -> ' + fn + 'install',
      fn + 'unreachable -> ' + property + 'unreachable.patch@57:29',
      fn + 'unreachable -> ' + fn + 'patch',
      fn + 'unreachable -> ' + fn + 'spare',
      fn + 'reset -> ' + fn + 'revert',
      fn + 'reset -> ' + fn + 'patch',
      fn + 'repeat -> ' + property + 'repeat.patch@65:38',
      fn + 'repeat -> ' + fn + 'patch',
      fn + 'repeat -> ' + property + 'repeat.install@65:21',
      fn + 'repeat -> ' + fn + 'redirect',
      fn + 'repeat -> ' + property + 'repeat.patch@65:38',
      fn + 'repeat -> ' + fn + 'separate',
    ];
  });
  await assertCachedValues(files, expected, 114);
});

test('shares named writer effects across every private copy of a literal', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
function installed(this:{go:typeof first}){this.go=active}
function patch(this:{go:typeof first}){this.go=spare}
function install(this:{patch:typeof patch}){this.patch=installed}
function revert(this:{patch:typeof patch}){this.patch=patch}
export function chain(){
 const box={go:first,install,patch}
 const a=box;const b=a
 b.install();a.patch();return box.go()
}
export function side(){
 const box={go:first,install,patch}
 const a=box;const b=box
 a.install();b.patch();return b.go()
}
export function uncertain(flag=false){
 const key=flag?'install':'revert'
 const box={go:first,install,patch,revert};const a=box;const b=a
 b[key]();a.patch();return a.go()
}
export function key(){
 const name='install'
 const box={go:first,install,patch};const a=box;const b=a
 a[name]();b.patch();return b.go()
}
export function earlier(){
 const box={go:first,install,patch};const a=box;const b=a
 b.patch();a.install();return box.go()
}
export function shadow(){
 function installed(this:{go:typeof first}){this.go=spare}
 const box={go:first,install,patch};const a=box;const b=a
 a.install();b.patch();return box.go()
}
export function untouched(){
 const box={go:first,install,patch,keep:spare};const a=box;const b=a
 b.install();a.patch();return a.keep()
}
export function peer(){
 const box={go:first,install,patch};const a=box;const b=a
 const separate={go:first,install,patch}
 separate.install();b.patch();return box.go()
}
export function alone(){
 const box={go:first,install,patch};const a=box;const b=a
 return b.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:(\{[^}]+\})\)/g,
      '/** @this {$2} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    const property = 'Property:' + file + ':';
    return [
      fn + 'chain -> ' + property + 'chain.install@8:21',
      fn + 'chain -> ' + property + 'chain.patch@8:29',
      fn + 'chain -> ' + fn + 'install',
      fn + 'chain -> ' + fn + 'installed',
      fn + 'chain -> ' + fn + 'active',
      fn + 'side -> ' + property + 'side.install@13:21',
      fn + 'side -> ' + property + 'side.patch@13:29',
      fn + 'side -> ' + fn + 'install',
      fn + 'side -> ' + fn + 'installed',
      fn + 'side -> ' + fn + 'active',
      fn + 'key -> ' + property + 'key.install@24:21',
      fn + 'key -> ' + property + 'key.patch@24:29',
      fn + 'key -> ' + fn + 'install',
      fn + 'key -> ' + fn + 'installed',
      fn + 'key -> ' + fn + 'active',
      fn + 'earlier -> ' + property + 'earlier.patch@28:29',
      fn + 'earlier -> ' + property + 'earlier.install@28:21',
      fn + 'earlier -> ' + fn + 'patch',
      fn + 'earlier -> ' + fn + 'install',
      fn + 'earlier -> ' + fn + 'spare',
      fn + 'shadow -> ' + property + 'shadow.install@33:21',
      fn + 'shadow -> ' + property + 'shadow.patch@33:29',
      fn + 'shadow -> ' + fn + 'install',
      fn + 'shadow -> ' + fn + 'installed',
      fn + 'shadow -> ' + fn + 'active',
      fn + 'untouched -> ' + property + 'untouched.install@37:21',
      fn + 'untouched -> ' + property + 'untouched.patch@37:29',
      fn + 'untouched -> ' + property + 'untouched.keep@37:35',
      fn + 'untouched -> ' + fn + 'install',
      fn + 'untouched -> ' + fn + 'installed',
      fn + 'untouched -> ' + fn + 'spare',
      fn + 'peer -> ' + property + 'peer.install@42:26',
      fn + 'peer -> ' + property + 'peer.patch@41:29',
      fn + 'peer -> ' + fn + 'install',
      fn + 'peer -> ' + fn + 'patch',
      fn + 'peer -> ' + fn + 'spare',
      fn + 'alone -> ' + property + 'alone.go@46:12',
      fn + 'alone -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 74);
});

test('uses the writer stored on a private literal at each call', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
function installed(this:{go:typeof first}){this.go=active}
function patch(this:{go:typeof first}){this.go=spare}
function install(this:{patch:typeof patch}){this.patch=installed}
function revert(this:{patch:typeof patch}){this.patch=patch}
export function direct(){
 const box={go:first,patch};box.patch=installed
 box.patch();return box.go()
}
export function joined(){
 const box={go:first,patch};const a=box;const b=a
 const key='patch';b[key]=installed;a[key]();return box.go()
}
export function siblings(){
 const box={go:first,patch,keep:spare};const a=box;const b=box
 a.patch=installed;b.patch();return a.keep()
}
export function prior(){
 const box={go:first,patch};box.go=active;box.patch=patch
 box.patch();return box.go()
}
export function later(){
 const box={go:first,patch};box.patch=patch;box.patch()
 box.go=active;return box.go()
}
export function selected(){
 const box={go:first,patch,revert};box.patch=installed
 box.revert();box.patch();return box.go()
}
export function same(flag=false){
 const box={go:first,patch}
 if(flag)box.patch=installed;else box.patch=installed
 box.patch();return box.go()
}
export function uncertain(flag=false){
 const box={go:first,patch}
 if(flag)box.patch=installed;else box.patch=patch
 box.patch();return box.go()
}
export function dynamic(flag=false){
 const key=flag?'install':'revert'
 const box={go:first,install,patch,revert}
 box.patch=installed;box[key]();box.patch();return box.go()
}
export function earlier(){
 const box={go:first,patch}
 run();box.patch=installed;return box.go()
 function run(){box.patch()}
}
export function captured(){
 const box={go:first,patch}
 box.patch=installed;run();return box.go()
 function run(){box.patch()}
}
export function written(){
 const box={go:first,patch}
 run();box.patch();return box.go()
 function run(){box.patch=installed}
}
export function shadow(){
 function installed(this:{go:typeof first}){this.go=spare}
 const box={go:first,patch}
 box.patch=installed;box.patch();return box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:(\{[^}]+\})\)/g,
      '/** @this {$2} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    // The compiler retains the initial signature. Definite stores prove the executable target.
    // Both possible writers must stay unresolved in uncertain and dynamic.
    return [
      fn + 'direct -> ' + fn + 'installed',
      fn + 'direct -> ' + fn + 'active',
      fn + 'joined -> ' + fn + 'installed',
      fn + 'joined -> ' + fn + 'active',
      fn + 'siblings -> ' + fn + 'installed',
      fn + 'siblings -> ' + fn + 'spare',
      fn + 'prior -> ' + fn + 'patch',
      fn + 'prior -> ' + fn + 'spare',
      fn + 'later -> ' + fn + 'patch',
      fn + 'later -> ' + fn + 'active',
      fn + 'selected -> ' + fn + 'revert',
      fn + 'selected -> ' + fn + 'patch',
      fn + 'selected -> ' + fn + 'spare',
      fn + 'same -> ' + fn + 'installed',
      fn + 'same -> ' + fn + 'active',
      fn + 'earlier -> ' + fn + 'earlier.run@49:1',
      fn + 'earlier -> ' + fn + 'spare',
      fn + 'earlier.run@49:1 -> ' + fn + 'patch',
      fn + 'captured -> ' + fn + 'captured.run@54:1',
      fn + 'captured -> ' + fn + 'active',
      fn + 'captured.run@54:1 -> ' + fn + 'installed',
      fn + 'written -> ' + fn + 'written.run@59:1',
      fn + 'written -> ' + fn + 'active',
      fn + 'written -> ' + fn + 'installed',
      fn + 'shadow -> ' + fn + 'shadow.installed@62:' + (file === 'plain.js' ? 34 : 1),
      fn + 'shadow -> ' + fn + 'spare',
    ];
  });
  await assertCachedValues(files, expected, 104);
});

test('keeps private callbacks after disjoint writes and discarded closures', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
function patch(this:{go:typeof first}){this.go=spare}
function defers(this:{go:typeof first}){return ()=>{this.go=spare}}
function separate(this:{go:typeof first}){const other={go:spare};other.go=active}
function indirect(this:{go:typeof first}){const exposed=this;if(Math.random())exposed.go=active}
function indexed(this:{go:typeof first}){if(Math.random())this['go']=active}
export function untouched(){
 const box={go:first,patch};box.patch=separate;box.patch();return box.go()
}
export function ignored(){
 const box={go:first,patch};box.patch=defers;box.patch();return box.go()
}
export function repeated(){
 const box={go:first,patch:defers};box.patch=defers;box.patch();return box.go()
}
export function invoked(){
 const box={go:first,patch:defers};box.patch=defers;if(Math.random())box.patch()();return box.go()
}
export function alias(){
 const box={go:first,patch};box.patch=indirect;box.patch();return box.go()
}
export function quoted(){
 const box={go:first,patch};box.patch=indexed;box.patch();return box.go()
}
export function shadow(){
 function separate(this:{go:typeof first}){this.go=active}
 const box={go:first,patch};box.patch=separate;box.patch();return box.go()
}
export function closure(){
 const box={go:first,patch}
 function install(){if(Math.random())box.go=active}
 box.patch=install;box.patch();return box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:(\{[^}]+\})\)/g,
      '/** @this {$2} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    // Calling the returned closure, assigning through an alias or closing over
    // the receiver can still replace first, even without a direct this.go store.
    return [
      fn + 'untouched -> ' + fn + 'separate',
      fn + 'untouched -> ' + fn + 'first',
      fn + 'ignored -> ' + fn + 'defers',
      fn + 'ignored -> ' + fn + 'first',
      fn + 'repeated -> ' + fn + 'defers',
      fn + 'repeated -> ' + fn + 'first',
      fn + 'invoked -> ' + fn + 'defers',
      fn + 'alias -> ' + fn + 'indirect',
      fn + 'quoted -> ' + fn + 'indexed',
      fn + 'shadow -> ' + fn + 'shadow.separate@27:' + (file === 'plain.js' ? 34 : 1),
      fn + 'shadow -> ' + fn + 'active',
      fn + 'closure -> ' + fn + 'closure.install@32:1',
    ];
  });
  await assertCachedValues(files, expected, 64);
});

test('keeps an indexed assignment in a named writer on its private receiver', async () => {
  const source = String.raw`function first(){return 1}
function active(){return 2}
function spare(){return 3}
function patch(this:{go:typeof first,other:typeof first}){this['go']=active}
function restore(this:{go:typeof first,other:typeof first}){(this)['g\u006f']=spare}
function sibling(this:{go:typeof first,other:typeof first}){this['other']=spare}
function possible(this:{go:typeof first,other:typeof first}){this[Math.random()?'go':'other']=active}
function idle(){}
export function initial(){
 const box={go:first,write:patch,other:first}
 box.write();return box.go()
}
export function install(){
 const box={go:first,write:idle,other:first}
 box.write=patch;box.write();return box.go()
}
export function copied(){
 const box={go:first,write:idle,other:first};const ref=box
 ref.write=restore;box.write();return ref.go()
}
export function intact(){
 const box={go:first,write:idle,other:first}
 box.write=sibling;box.write();return box.go()
}
export function prior(){
 const box={go:first,write:idle,other:first}
 box.write=patch;const result=box.go();box.write();return result
}
export function latest(){
 const box={go:first,write:idle,other:first}
 box.write=patch;box.write();box.go=spare;return box.go()
}
export function dynamic(){
 const box={go:first,write:idle,other:first}
 box.write=possible;box.write();return box.go()
}
export function shadow(){
 function patch(this:{go:typeof first,other:typeof first}){this['other']=active}
 const box={go:first,write:idle,other:first}
 box.write=patch;box.write();return box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:(\{[^}]+\})\)/g,
      '/** @this {$2} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    return [
      fn + 'initial -> Property:' + file + ':initial.write@9:21',
      fn + 'initial -> ' + fn + 'patch',
      fn + 'initial -> ' + fn + 'active',
      fn + 'install -> ' + fn + 'patch',
      fn + 'install -> ' + fn + 'active',
      fn + 'copied -> ' + fn + 'restore',
      fn + 'copied -> ' + fn + 'spare',
      fn + 'intact -> ' + fn + 'sibling',
      fn + 'intact -> ' + fn + 'first',
      fn + 'prior -> ' + fn + 'patch',
      fn + 'prior -> ' + fn + 'first',
      fn + 'latest -> ' + fn + 'patch',
      fn + 'latest -> ' + fn + 'spare',
      fn + 'dynamic -> ' + fn + 'possible',
      fn + 'shadow -> ' + fn + 'shadow.patch@37:' + (file === 'plain.js' ? 53 : 1),
      fn + 'shadow -> ' + fn + 'first',
    ];
  });
  await assertCachedValues(files, expected, 74);
});

test('uses the lexical key of grouped receiver writes and respects later direct stores', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
function install(this:{go:typeof first,other:typeof first}){const key='go';this[key]=active}
function switchKey(this:{go:typeof first,other:typeof first}){const go='other';this[go]=spare}
function wrapped(this:{go:typeof first,other:typeof first}){((this)['go'])=active}
function grouped(this:{go:typeof first,other:typeof first}){((this.go)=spare)}
function defers(this:{go:typeof first,other:typeof first}){return ()=>{this['go']=spare}}
function unknown(this:{go:typeof first,other:typeof first}){this[Math.random()?'go':'other']=active}
function idle(){}
export function direct(){
 const box={go:first,other:first,write:install}
 box.write();return box.go()
}
export function sibling(){
 const box={go:first,other:first,write:idle}
 box.write=install;box.write();return box.other()
}
export function misleading(){
 const box={go:first,other:first,write:idle}
 box.write=switchKey;box.write();return box.go()
}
export function selected(){
 const box={go:first,other:first,write:idle}
 box.write=switchKey;box.write();return box.other()
}
export function ignored(){
 const box={go:first,other:first,write:defers}
 box.write();return box.go()
}
export function later(){
 const box={go:first,other:first,write:idle}
 box.write=unknown;box.write();box.go=spare;return box.go()
}
export function left(){
 const box={go:first,other:first,write:idle}
 box.write=wrapped;box.write();return box.go()
}
export function assignment(){
 const box={go:first,other:first,write:idle}
 box.write=grouped;box.write();return box.go()
}
function expose(this:{go:typeof first,other:typeof first}){this[Object.defineProperty(this,'go',{get:factory,set:idle})?'other':'go']=active}
function factory(){return active}
export function escaped(){
 const box={go:first,other:first,write:idle}
 box.write=expose;box.write();box.go=spare;return box.go()
}
export function called(){
 const box={go:first,other:first,write:defers}
 box.write()();return box.go()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:(\{[^}]+\})\)/g,
      '/** @this {$2} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    const property = 'Property:' + file + ':';
    return [
      fn + 'direct -> ' + property + 'direct.write@11:33',
      fn + 'direct -> ' + fn + 'install',
      fn + 'direct -> ' + fn + 'active',
      fn + 'sibling -> ' + fn + 'install',
      fn + 'sibling -> ' + fn + 'first',
      fn + 'misleading -> ' + fn + 'switchKey',
      fn + 'misleading -> ' + fn + 'first',
      fn + 'selected -> ' + fn + 'switchKey',
      fn + 'selected -> ' + fn + 'spare',
      fn + 'ignored -> ' + property + 'ignored.write@27:33',
      fn + 'ignored -> ' + property + 'ignored.go@27:12',
      fn + 'ignored -> ' + fn + 'defers',
      fn + 'ignored -> ' + fn + 'first',
      fn + 'later -> ' + fn + 'unknown',
      fn + 'later -> ' + fn + 'spare',
      fn + 'left -> ' + fn + 'wrapped',
      fn + 'left -> ' + fn + 'active',
      fn + 'assignment -> ' + fn + 'grouped',
      fn + 'assignment -> ' + fn + 'spare',
      fn + 'escaped -> ' + fn + 'expose',
      fn + 'called -> ' + property + 'called.write@49:33',
      fn + 'called -> ' + fn + 'defers',
    ];
  });
  await assertCachedValues(files, expected, 96);
});

test('distinguishes a symbol store from a matching string and a shadowed Symbol', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
function patch(this:{[Symbol.iterator]:typeof first,"[Symbol.iterator]":typeof first}){this[Symbol.iterator]=active}
function decoy(this:{[Symbol.iterator]:typeof first,"[Symbol.iterator]":typeof first}){this["[Symbol.iterator]"]=spare}
function alias(this:{[Symbol.iterator]:typeof first,"[Symbol.iterator]":typeof first}){this[Symbol["iterator"]]=active}
function idle(){}
export function assigned(){const box={[Symbol.iterator]:first,"[Symbol.iterator]":first,update:idle};box.update=patch;box.update();return box[Symbol.iterator]()}
export function initial(){const box={[Symbol.iterator]:first,"[Symbol.iterator]":first,update:patch};box.update();return box[Symbol.iterator]()}
export function namedField(){const box={[Symbol.iterator]:first,"[Symbol.iterator]":first,update:decoy};box.update();return box[Symbol.iterator]()}
export function indexed(){const box={[Symbol.iterator]:first,"[Symbol.iterator]":first,update:alias};box.update();return box[Symbol.iterator]()}
export function shadow(){
 const box={[Symbol.iterator]:first,"[Symbol.iterator]":spare,update:idle}
 {
  const Symbol={iterator:Math.random()?globalThis.Symbol.iterator:"[Symbol.iterator]"}
  function apply(this:{[key:string]:typeof first,[key:symbol]:typeof first}){this[Symbol.iterator]=active}
  box.update=apply;box.update()
 }
 return box[Symbol.iterator]()
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:(\{[^}]+\})\)/g,
      '/** @this {$2} */ function $1()',
    ),
  };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    const property = 'Property:' + file + ':';
    return [
      fn + 'assigned -> ' + fn + 'patch',
      fn + 'assigned -> ' + fn + 'active',
      fn + 'initial -> ' + property + 'initial.update@8:87',
      fn + 'initial -> ' + fn + 'patch',
      fn + 'initial -> ' + fn + 'active',
      fn + 'namedField -> ' + property + 'namedField.update@9:90',
      fn + 'namedField -> ' + fn + 'decoy',
      fn + 'namedField -> ' + fn + 'first',
      fn + 'indexed -> ' + property + 'indexed.update@10:87',
      fn + 'indexed -> ' + fn + 'alias',
      fn + 'indexed -> ' + fn + 'active',
      fn + 'shadow -> ' + fn + 'shadow.apply@15:' + (file === 'plain.js' ? 71 : 2),
    ];
  });
  await assertCachedValues(files, expected, 42);
});

async function assertCachedValues(
  files: Record<string, string>,
  expected: string[],
  total: number,
  assignments: readonly [
    start: string,
    end: string,
    target: string,
    rhsStart: string,
    rhsEnd: string,
  ][] = [],
) {
  const sites = (await choiceSignatures(files, 'FUNCTION_VALUES')).slice();
  assert.equal(sites.length, total);
  // The compiler reads the identifier. The graph records the full RHS
  // for evaluation order. Pin both ranges and the declaration independently.
  for (const file of Object.keys(files)) {
    for (const [start, end, target, rhsStart, rhsEnd] of assignments) {
      const index = sites.findIndex((s) => s.file === file && s.start === start && s.end === end);
      assert.equal(sites[index]?.target, file + '#' + target);
      sites[index] = { ...sites[index], start: rhsStart, end: rhsEnd };
    }
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    const reads = [...graph.iterRelationshipsByType('USES')]
      .filter((edge) => edge.reason === 'scope-resolution: value-ref')
      .map((edge) => {
        const owner = graph.getNode(edge.sourceId);
        const site = relationshipSite('USES', edge, owner?.properties.filePath);
        assert.ok(site, edge.id);
        const declaration = graphDeclaration(owner);
        return {
          ...site,
          status: 'resolved',
          owner: declaration,
          ...(owner?.label === 'Method' ? { ownerDeclaration: declaration } : {}),
          target: graphDeclaration(graph.getNode(edge.targetId)),
        };
      });
    assert.equal(reads.length, sites.length);
    for (const site of sites) {
      const read = reads.find(
        (s) => s.file === site.file && s.start === site.start && s.end === site.end,
      );
      assert.deepEqual(read, site);
    }
  });
}

test('compares immutable computed keys after both branches resolve', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function left(flag=false){const box={go:first};const key='go';if(flag)box[key]=active;else box.go=spare;return box.go()}
export function right(flag=false){const box={go:first};box.go=active;const key='go';if(flag)box.go=spare;else box[key]=first;return box.go()}
export function both(flag=false){const box={go:first};const key='go',other=key;if(flag){box[key]=active}else{box[other]=spare}return box.go()}
export function same(flag=false){const box={go:first};const key='go';if(flag)box[(key)]=active;else box.go=active;return box.go()}
export function one(flag=false){const box={go:first};const key='go';if(flag)box[key]=active;return box.go()}
export function sibling(flag=false){const box={go:first,x:spare};const key='x';if(flag)box[key]=active;else box.go=spare;return box.go()}
export function shadow(flag=false){const box={go:first,x:spare};const key='go';if(flag){const key='x';box[key]=active}else box.go=spare;return box.go()}
export function earlier(flag=false){const box={go:first};const key='go';const saved=box.go;if(flag)box[key]=active;else box.go=spare;return saved()}
export function later(flag=false){const box={go:first};const key='go';if(flag)box[key]=active;else box.go=spare;box.go=first;return box.go()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['left', '4:118', '4:126', ['active', 'spare']],
    ['right', '5:132', '5:140', ['spare', 'first']],
    ['both', '6:133', '6:141', ['active', 'spare']],
    ['same', '7:121', '7:129', 'active'],
    ['one', '8:99', '8:107', ['first', 'active']],
    ['sibling', '9:128', '9:136', ['first', 'spare']],
    ['shadow', '10:143', '10:151', ['first', 'spare']],
    ['earlier', '11:140', '11:147', 'first'],
    ['later', '12:132', '12:140', 'first'],
  ]);
});

test('excludes only unreachable stores under an immediate repeated parameter test', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function repeated(flag=false){const box={go:first};if(flag){if(flag)box.go=active;else box.go=spare}return box.go()}
export function inverted(flag=false){const box={go:first};if(flag){if(!flag)box.go=spare;else box.go=active}return box.go()}
export function negated(flag=false){const box={go:first};if(!flag){if(flag)box.go=spare;else box.go=active}return box.go()}
export function skipped(flag=false){const box={go:first};if(flag){if(!flag)box.go=spare}return box.go()}
export function either(flag=false){const box={go:first};if(flag)box.go=active;else if(flag)box.go=first;else box.go=spare;return box.go()}
export function all(flag=false){const box={go:first};if(flag){if(flag)box.go=active}else box.go=spare;return box.go()}
export function independent(flag=false,other=false){const box={go:first};if(flag){if(other)box.go=active;else box.go=spare}return box.go()}
export function shadow(flag=false,other=false){const box={go:first};if(flag){const flag=other;if(flag)box.go=active;else box.go=spare}return box.go()}
export function changed(flag=false,other=false){const box={go:first};if(flag){flag=other;if(flag)box.go=active;else box.go=spare}return box.go()}
export function inactive(flag=false){const box={go:first};const key='go';if(false){if(flag)box[key]=active;else box.go=spare}return box.go()}
export function skippedLoop(flag=false){const box={go:first};while(false){if(flag)box.go=active;else box.go=spare}return box.go()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['repeated', '4:114', '4:122', ['first', 'active']],
    ['inverted', '5:115', '5:123', ['first', 'active']],
    ['negated', '6:114', '6:122', ['first', 'active']],
    ['skipped', '7:95', '7:103', 'first', 'go@6:47'],
    ['either', '8:129', '8:137', ['active', 'spare']],
    ['all', '9:109', '9:117', ['active', 'spare']],
    ['independent', '10:130', '10:138', ['first', 'active', 'spare']],
    ['shadow', '11:141', '11:149', ['first', 'active', 'spare']],
    ['changed', '12:136', '12:144', ['first', 'active', 'spare']],
    ['inactive', '13:132', '13:140', 'first', 'go@12:48'],
    ['skippedLoop', '14:121', '14:129', 'first', 'go@13:51'],
  ]);
});

test('retains a callback selected by the guard immediately before its assignment', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function chosen(flag=false){const box={go:first};if(flag)box.go=active;else box.go=flag?first:spare;return box.go()}
export function logical(flag=false){const box={go:first};if(flag)box.go=!flag?first:active;else box.go=spare;return box.go()}
export function both(flag=false){const box={go:first};if(flag)box.go=flag?active:first;else box.go=flag?first:spare;return box.go()}
export function grouped(flag=false){const box={go:first};box.go=active;if(flag)box.go=((flag?first:active));else box.go=spare;return box.go()}
export function saved(flag=false){const box={go:first};const saved=box.go;if(flag)box.go=active;else box.go=flag?first:spare;return saved()}
export function later(flag=false){const box={go:first};if(flag)box.go=active;else box.go=flag?first:spare;box.go=first;return box.go()}
export function shadow(flag=false){const box={go:first};if(flag)box.go=active;else{const box={go:active};box.go=flag?first:spare}return box.go()}
export function independent(flag=false,other=false){const box={go:first};if(flag)box.go=active;else box.go=other?active:first;return box.go()}
export function inverted(flag=false){const box={go:first};if(!flag)box.go=active;else box.go=!flag?first:spare;return box.go()}`;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['chosen', '4:114', '4:122', ['active', 'spare']],
      ['logical', '5:116', '5:124', ['active', 'spare']],
      ['both', '6:123', '6:131', ['active', 'spare']],
      ['grouped', '7:133', '7:141', ['first', 'spare']],
      ['saved', '8:132', '8:139', 'first'],
      ['later', '9:126', '9:134', 'first'],
      ['shadow', '10:136', '10:144', ['first', 'active']],
      ['independent', '11:133', '11:141', ['first', 'active']],
      ['inverted', '12:118', '12:126', ['active', 'spare']],
    ],
    [
      ['chosen', '4:90', '4:106', 'spare'],
      ['logical', '5:72', '5:90', 'active'],
      ['both', '6:69', '6:86', 'active'],
      ['both', '6:99', '6:115', 'spare'],
      ['grouped', '7:86', '7:107', 'first'],
      ['saved', '8:108', '8:124', 'spare'],
      ['later', '9:89', '9:105', 'spare'],
      ['inverted', '12:93', '12:110', 'spare'],
    ],
  );
});

test('uses an immediate branch alias without crossing a receiver declaration', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function shadow(flag=false){const box={go:first};box.go=active;if(flag)box.go=spare;else{const spare=first;box.go=spare}return box.go()}
export function local(flag=false){const box={go:first};if(flag)box.go=active;else{const saved=spare;box.go=saved}return box.go()}
export function split(flag=false){const box={go:first};if(flag){const saved=active;box.go=saved}else{const saved=spare;box.go=saved}return box.go()}
export function receiver(flag=false){const box={go:first};if(flag)box.go=active;else{const box={go:active};box.go=spare}return box.go()}
export function peer(flag=false){const box={go:first},other={go:active};if(flag)box.go=active;else{const box=other;box.go=spare}return box.go()}
export function mutable(flag=false){const box={go:first};if(flag){let saved=active;box.go=saved}else box.go=spare;return box.go()}
export function grouped(flag=false){const box={go:first};if(flag)box.go=active;else{const saved=(spare);box.go=(saved)}return box.go()}
export function sibling(flag=false){const box={go:first,x:spare};if(flag)box.go=active;else{const saved=spare;box.x=saved}return box.go()}
export function saved(flag=false){const box={go:first};const f=box.go;if(flag)box.go=active;else{const x=spare;box.go=x}return f()}
export function reset(flag=false){const box={go:first};if(flag)box.go=active;else{const saved=spare;box.go=saved}box.go=first;return box.go()}`;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['shadow', '4:134', '4:142', ['first', 'spare']],
      ['local', '5:120', '5:128', ['active', 'spare']],
      ['split', '6:139', '6:147', ['active', 'spare']],
      ['receiver', '7:127', '7:135', ['active', 'first']],
      ['peer', '8:135', '8:143', ['active', 'first']],
      ['mutable', '9:121', '9:129', ['active', 'spare']],
      ['grouped', '10:126', '10:134', ['active', 'spare']],
      ['sibling', '11:129', '11:137', ['active', 'first']],
      ['saved', '12:127', '12:130', 'first'],
      ['reset', '13:133', '13:141', 'first'],
    ],
    [
      ['shadow', '4:108', '4:113', 'first'],
      ['local', '5:94', '5:99', 'spare'],
      ['split', '6:76', '6:82', 'active'],
      ['split', '6:113', '6:118', 'spare'],
      ['mutable', '9:76', '9:82', 'active'],
      ['grouped', '10:97', '10:102', 'spare'],
      ['sibling', '11:104', '11:109', 'spare'],
      ['saved', '12:105', '12:110', 'spare'],
      ['reset', '13:94', '13:99', 'spare'],
    ],
  );
});

test('keeps a branch-local initializer at the first reachable member store', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function shadowed(flag=false){const box={go:first};if(flag){const active=spare;box.go=active}else box.go=first;return box.go()}
export function prior(flag=false){const box={go:first};if(flag){box.go=spare;let cb=active;box.go=cb}else box.go=first;return box.go()}
export function later(flag=false){const box={go:first};if(flag){const cb=active;box.go=cb;box.go=spare}else box.go=spare;return box.go()}
export function saved(flag=false){const box={go:first};const fn=box.go;if(flag){let cb=active;box.go=cb}else box.go=spare;return fn()}
export function never(flag=false){function run(){box.go=first}const box={go:first};if(flag){let cb=active;box.go=cb}else box.go=spare;return box.go()}
export function conditional(flag=false){const box={go:first};if(flag){let cb=active;box.go=cb}if(!flag)box.go=spare;return box.go()}
export function coalesced(flag=false){const box={go:first};if(flag){let cb=active;box.go=cb}if(flag)box.go=spare;return box.go()}`;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['shadowed', '4:125', '4:133', ['first', 'spare']],
      ['prior', '5:126', '5:134', ['first', 'active']],
      ['later', '6:128', '6:136', 'spare'],
      ['saved', '7:129', '7:133', 'first'],
      ['never', '8:141', '8:149', ['active', 'spare']],
      ['conditional', '9:123', '9:131', ['active', 'spare']],
      ['coalesced', '10:120', '10:128', ['first', 'spare']],
    ],
    [
      ['shadowed', '4:80', '4:85', 'spare'],
      ['prior', '5:84', '5:90', 'active'],
      ['never', '8:99', '8:105', 'active'],
      ['conditional', '9:77', '9:83', 'active'],
    ],
  );
});

test('retains a stored callback when its branch-local alias is reassigned', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
function third(){return 4}
export function direct(flag=false){const box={go:first,x:first};if(flag){let cb=active;box.go=cb;cb=third}else box.go=spare;return box.go()}
export function opposite(flag=false){const box={go:first,x:first};if(flag)box.go=spare;else{let cb=active;box.go=cb;cb=third}return box.go()}
export function shadowed(flag=false){const box={go:first,x:first};if(flag){let spare=active;box.go=spare;spare=third}else box.go=spare;return box.go()}
export function index(flag=false){const box={go:first,x:first};if(flag){let cb=active;box["go"]=cb;cb=third}else box.go=spare;return box.go()}
export function both(flag=false){const box={go:first,x:first};if(flag){let cb=active;box.go=cb;cb=third}else{let cb=spare;box.go=cb;cb=third}return box.go()}
export function comment(flag=false){const box={go:first,x:first};if(flag){let cb=active;box.go=cb;/*mutate*/cb=third}else box.go=spare;return box.go()}
export function alternate(flag=false){const box={go:first,x:first};if(flag){let cb=active;box.go=cb;cb=third}if(!flag)box.go=spare;return box.go()}
export function repeated(flag=false){const box={go:first,x:first};if(flag){let cb=active;box.go=cb;cb=third}if(flag)box.go=spare;return box.go()}
export function saved(flag=false){const box={go:first,x:first};const held=box.go;if(flag){let cb=active;box.go=cb;cb=third}else box.go=spare;return held()}
export function later(flag=false){const box={go:first,x:first};if(flag){let cb=active;box.go=cb;cb=third}else box.go=spare;box.go=first;return box.go()}
export function unrelated(flag=false){const box={go:first,x:first};if(flag){let cb=active;box.x=cb;cb=third}else box.go=spare;return box.go()}
export function withNote(flag=false){const box={go:first,x:first};if(flag){let cb=active;/*read*/box.go=cb;cb=third}else box.go=spare;return box.go()}
export function grouped(flag=false){const box={go:first,x:first};if(flag){let cb=active;box.go=(cb);(cb)=third}else box.go=spare;return box.go()}`;
  const alternatives = ['active', 'spare'] as const;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['direct', '5:131', '5:139', alternatives],
      ['opposite', '6:132', '6:140', alternatives],
      ['shadowed', '7:142', '7:150', alternatives],
      ['index', '8:133', '8:141', alternatives],
      ['both', '9:148', '9:156', alternatives],
      ['comment', '10:142', '10:150', alternatives],
      ['alternate', '11:138', '11:146', alternatives],
      ['repeated', '12:136', '12:144', ['first', 'spare']],
      ['saved', '13:148', '13:154', 'first'],
      ['later', '14:143', '14:151', 'first'],
      ['unrelated', '15:133', '15:141', ['first', 'spare']],
      ['withNote', '16:141', '16:149', alternatives],
      ['grouped', '17:136', '17:144', alternatives],
    ],
    [
      ['direct', '5:80', '5:86', 'active'],
      ['shadowed', '7:85', '7:91', 'active'],
      ['both', '9:78', '9:84', 'active'],
      ['both', '9:116', '9:121', 'spare'],
    ],
  );
});

test('keeps assignments in uncalled local callbacks out of the enclosing receiver', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
export function lazy(){const old={reset:first,side:first};const box={run:()=>(old.reset=third)};return old.reset()}
export function method(){const old={reset(){return 1},side:first};const box={run(){return (old.reset=third)}};return old.reset()}
export function getter(){const old={reset:()=>1,side:first};const box={get reset(){return (old.reset=third)}};return old.reset()}
export function array(){const old={reset:function(){return 1},side:first};const box=[()=>(old.reset=third)];return old.reset()}
export function delayed(){const old={reset:first,side:first};const x=()=>(old.reset=third);return old.reset()}
export function wrapped(){const old={reset:first,side:first};const x=(function(){return (old.reset=third)});return old.reset()}
export function guarded(flag=false){const old={reset:first,side:first};const box={run:()=>(old.reset=third)};if(flag)old.reset=other;return old.reset()}
export function shadowed(){const old={reset:first,side:first};const x=()=>(old.reset=third);{const x=first;void x}return old.reset()}
export function active(){const old={reset:first,side:first};const run=()=>{old.reset=third};run();return old.reset()}
export function internal(){const old={reset:first,side:first};const run=()=>{old.reset=third;return old.side()};return run}
export function used(flag=false){const old={reset:first,side:first};const box={get run(){return (old.reset=third)}};if(flag)void box.run;return old.reset()}
export function captured(flag=false){const old={reset:first,side:first};const use=()=>alias.run;const box={get run(){return (old.reset=third)}};const alias=box;if(flag)use();return old.reset()}`;
  await assertInitialCallbackCalls(
    { 'one.ts': source, 'two.js': source },
    [
      ['lazy', '4:103', '4:114', 'first', 'reset@3:34'],
      ['method', '5:117', '5:128', undefined, { method: 'reset@4:36#0' }, '5:36'],
      ['getter', '6:117', '6:128', 'getter.reset@5:36', undefined, '6:42'],
      ['array', '7:115', '7:126', 'array.reset@6:35', undefined, '7:41'],
      ['delayed', '8:98', '8:109', 'first', 'reset@7:37'],
      ['wrapped', '9:115', '9:126', 'first', 'reset@8:37'],
      ['guarded', '10:140', '10:151', ['first', 'other']],
      ['shadowed', '11:121', '11:132', 'first', 'reset@10:38'],
      ['active', '12:92', '12:97', 'active.run@11:60', undefined, '12:70'],
      ['active', '12:105', '12:116', 'third'],
      ['internal.run@12:62', '13:100', '13:110', 'first'],
      ['used', '14:144', '14:155', ['first', 'third']],
      ['captured', '15:168', '15:173', 'captured.use@14:72', undefined, '15:82'],
      ['captured', '15:181', '15:192', ['first', 'third']],
    ],
    [
      ['lazy.run@3:69', '4:88', '4:93', 'third'],
      ['array', '7:100', '7:105', 'third'],
      ['delayed.x@7:61', '8:84', '8:89', 'third'],
      ['wrapped.x@8:61', '9:99', '9:104', 'third'],
      ['guarded.run@9:82', '10:101', '10:106', 'third'],
      ['shadowed.x@10:62', '11:85', '11:90', 'third'],
      ['active.run@11:60', '12:85', '12:90', 'third'],
      ['internal.run@12:62', '13:87', '13:92', 'third'],
    ],
  );
});

test('keeps the incoming callback across deferred field initializers', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
export function method(flag=false){const old={reset(){return 1},side:first};const box={run:()=>(old.reset=third)};if(flag)old.reset=other;return old.reset()}
export function arrow(flag=false){const old={reset:()=>1,side:first};const box={run:function(){return old.reset=third}};if(flag)old.reset=other;return old.reset()}
export function source(flag=false){const old={reset:function(){return 1},side:first};const box={run:()=>1};if(flag)old.reset=other;return old.reset()}
export function written(flag=false){const old={reset:first,side:first};const box={run:()=>1,now:(old.reset=third)};if(flag)old.reset=other;return old.reset()}
export function mixed(flag=false){const old={reset(){return 1},side:first};const box={run:()=>1,now:(old.reset=third)};if(flag)old.reset=other;return old.reset()}
export function computed(flag=false){const old={reset(){return 1},side:first};const box={[(old.reset=third,'run')]:()=>1};if(flag)old.reset=other;return old.reset()}
export function grouped(flag=false){const old={reset(){return 1},side:first};const box={run:(()=>1)};if(flag)old.reset=other;return old.reset()}`;
  await assertInitialCallbackCalls(
    { 'one.ts': source, 'two.js': source },
    [
      ['method', '4:145', '4:156', 'other', { method: 'reset@3:46#0' }, '4:46'],
      ['arrow', '5:151', '5:162', ['arrow.reset@4:45', 'other'], undefined, '5:51'],
      ['source', '6:138', '6:149', ['source.reset@5:46', 'other'], undefined, '6:52'],
      ['written', '7:146', '7:157', ['third', 'other']],
      ['mixed', '8:150', '8:161', ['third', 'other'], undefined, '8:45'],
      ['computed', '9:153', '9:164', ['third', 'other'], undefined, '9:48'],
      ['grouped', '10:132', '10:143', 'other', { method: 'reset@9:47#0' }, '10:47'],
    ],
    [
      ['method.run@3:87', '4:106', '4:111', 'third'],
      ['arrow.run@4:80', '5:112', '5:117', 'third'],
      ['mixed', '8:111', '8:116', 'third'],
      ['computed', '9:101', '9:106', 'third'],
    ],
  );
});

test('retains only assignments that reach a call from guarded initializers', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
export function condguard(flag=false){const old={reset:first,side:first};if(flag){const box={reset:(old.reset=third)}};if(flag)old.reset=other;return old.reset()}
export function condlogical(flag=false){const old={reset:first,side:first};const box={reset:flag&&(old.reset=third)};if(flag)old.reset=other;return old.reset()}
export function guard(flag=false){const old={reset(){return 1},side:first};if(flag){const box={reset:(old.reset=third)}};return old.reset()}
export function logical(flag=false){const old={reset:()=>1,side:first};const box={reset:flag&&(old.reset=third)};return old.reset()}
export function ternary(flag=false){const old={reset:function(){return 1},side:first};const box={reset:flag?(old.reset=third):first};return old.reset()}
export function branch(flag=false){const old={reset(){return 1},side:first};const box=flag?{reset:(old.reset=third)}:null;return old.reset()}
export function inverse(flag=false){const old={reset:first,side:first};const box={reset:flag&&(old.reset=third)};if(!flag)old.reset=other;return old.reset()}
export function opposite(flag=false){const old={reset:first,side:first};if(flag){const box={reset:(old.reset=third)}};if(!flag)old.reset=other;return old.reset()}
export function reassign(flag=false){const old={reset:first,side:first};if(flag){const box={reset:(old.reset=third)};flag=false};if(flag)old.reset=other;return old.reset()}
export function tuple(flag=false){const old={reset:first,side:first};const x=[!flag||(old.reset=third)];if(flag)old.reset=other;return old.reset()}
export function separate(flag=false){const old={reset:first,side:first};const x={reset:flag&&(old.side=third)};if(flag)old.reset=other;return old.reset()}
export function nested(flag=false){const old={reset(){return 1},side:first};if (flag){if(flag){const box={run:(old.reset=third)}}};if(flag)old.reset=other;return old.reset()}
export function conditional(flag=false){const old={reset:first,side:first};const box={reset:flag?(old.reset=third):(old.reset=other)};return old.reset()}
export function nor(flag=false){const old={reset:first,side:first};const box={reset:flag||(old.reset=third)};if(!flag)old.reset=other;return old.reset()}
export function doubled(flag=false){const old={reset(){return 1},side:first};if(flag){const box={go:(old.reset=third)};const y={run:old.reset=other}};return old.reset()}
export function paired(flag=false){const old={reset:first,side:first};if(flag){const box={go:(old.reset=third)};const y={run:old.reset=other}};return old.reset()}
export function sequence(flag=false){const old={reset(){return 1},side:first};const box=flag?((old.reset=third),1):0;return old.reset()}`;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['condguard', '4:150', '4:161', ['first', 'other']],
      ['condlogical', '5:148', '5:159', ['first', 'other']],
      ['guard', '6:128', '6:139', 'third', { method: 'reset@5:45#0' }, '6:45'],
      ['logical', '7:120', '7:131', ['logical.reset@6:47', 'third'], undefined, '7:53'],
      ['ternary', '8:140', '8:151', ['ternary.reset@7:47', 'third'], undefined, '8:53'],
      ['branch', '9:129', '9:140', 'third', { method: 'reset@8:46#0' }, '9:46'],
      ['inverse', '10:145', '10:156', ['third', 'other']],
      ['opposite', '11:150', '11:161', ['third', 'other']],
      ['reassign', '12:160', '12:171', ['first', 'third']],
      ['tuple', '13:135', '13:146', ['first', 'other']],
      ['separate', '14:142', '14:153', ['first', 'other']],
      ['nested', '15:162', '15:173', 'other', { method: 'reset@14:46#0' }, '15:46'],
      ['conditional', '16:141', '16:152', ['third', 'other']],
      ['nor', '17:141', '17:152', ['first', 'other']],
      ['doubled', '18:157', '18:168', 'other', { method: 'reset@17:47#0' }, '18:47'],
      ['paired', '19:150', '19:161', ['first', 'other']],
      ['sequence', '20:124', '20:135', 'third', { method: 'reset@19:48#0' }, '20:48'],
    ],
    [
      ['condguard', '4:110', '4:115', 'third'],
      ['condlogical', '5:109', '5:114', 'third'],
      ['inverse', '10:105', '10:110', 'third'],
      ['tuple', '13:96', '13:101', 'third'],
      ['nested', '15:121', '15:126', 'third'],
      ['nor', '17:101', '17:106', 'third'],
      ['doubled', '18:111', '18:116', 'third'],
      ['paired', '19:104', '19:109', 'third'],
      ['sequence', '20:105', '20:110', 'third'],
    ],
  );
});

test('compares stable function declarations before publishing initializer writes', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
const alias=first;
export function distinct(){const old={reset:first,side:first};const saved=(first===third?other:(old.reset=third));return old.reset()}
export function reverse(){const old={reset:first,side:first};const saved=first!==third?(old.reset=third):other;return old.reset()}
export function same(){const old={reset:first,side:first};const saved=first===first?other:(old.reset=third);return old.reset()}
export function sameAlias(){const old={reset(){return 1},side:first};const saved=alias===first?other:(old.reset=third);return old.reset()}
export function differentAlias(){const old={reset:first,side:first};const saved=alias===third?other:(old.reset=third);return old.reset()}
export function later(){const old={reset:first,side:first};const saved=late===third?other:(old.reset=third);return old.reset()}
export function changed(flag=false){let select=first;if(flag)select=third;const old={reset:first,side:first};const saved=select===third?other:(old.reset=third);return old.reset()}
export function shadow(first=third){const old={reset:other,side:first};const saved=first===third?other:(old.reset=third);return old.reset()}
export function both(){const old={reset:first,side:first};const saved=first===third?(old.reset=other):(old.reset=third);return old.reset()}
export function dormant(){const old={reset(){return 1},side:first};const saved=false?(old.reset=third):first;return old.reset()}
export function active(){const old={reset:first,side:first};const saved=true?(old.reset=third):first;return old.reset()}
function late(){return 4}
export function following(flag=false){const old={reset:first,side:first};const saved=first===third?other:(old.reset=third);if(flag)old.reset=other;return old.reset()}`;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['distinct', '5:121', '5:132', 'third'],
      ['reverse', '6:118', '6:129', 'third'],
      ['same', '7:115', '7:126', 'first'],
      ['sameAlias', '8:126', '8:137', undefined, { method: 'reset@7:39#0' }, '8:39'],
      ['differentAlias', '9:125', '9:136', 'third'],
      ['later', '10:115', '10:126', 'third'],
      ['changed', '11:167', '11:178', ['first', 'third']],
      ['shadow', '12:128', '12:139', ['other', 'third'], undefined, '2:0'],
      ['both', '13:127', '13:138', 'third'],
      ['dormant', '14:116', '14:127', undefined, { method: 'reset@13:37#0' }, '14:37'],
      ['active', '15:108', '15:119', 'third'],
      ['following', '17:154', '17:165', ['third', 'other']],
    ],
    [
      ['distinct', '5:106', '5:111', 'third'],
      ['same', '7:101', '7:106', 'third'],
      ['sameAlias', '8:112', '8:117', 'third'],
      ['differentAlias', '9:111', '9:116', 'third'],
      ['dormant', '14:96', '14:101', 'third'],
    ],
  );
});

test('retains the last stored callback across standalone lexical blocks', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
export function block(){const old={reset(){return 1},side:first};{const x={go:(old.reset=third)}};return old.reset()}
export function nested(){const old={reset:()=>1,side:first};{{const x={go:(old.reset=third)}};};return old.reset()}
export function array(){const old={reset:function(){return 1},side:first};{const copy=[(old.reset=third)]};return old.reset()}
export function overwritten(){const old={reset(){return 1},side:first};{const x={go:(old.reset=third)};const y={go:(old.reset=other)}};return old.reset()}
export function preserved(){const old={reset(){return 1},side:first};{const old={reset:first};const x={go:(old.reset=third)}};return old.reset()}
export function inner(){const old={reset(){return 1},side:first};{const value=other;const x={go:(old.reset=value)}};return old.reset()}
export function separate(){const old={reset(){return 1},side:first};{const third=other;const x={go:(old.reset=third)}};return old.reset()}
export function unrelated(){const old={reset:first,side:first};{const x={go:(old.side=third)}};return old.reset()}`;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['block', '4:105', '4:116', 'third', undefined, '4:35'],
      ['nested', '5:103', '5:114', 'third', undefined, '5:42'],
      ['array', '6:114', '6:125', 'third', undefined, '6:41'],
      ['overwritten', '7:142', '7:153', 'other', undefined, '7:41'],
      ['preserved', '8:133', '8:144', undefined, { method: 'reset@7:39#0' }, '8:39'],
      ['inner', '9:123', '9:134', 'other', undefined, '9:35'],
      ['separate', '10:126', '10:137', 'other', undefined, '10:38'],
      ['unrelated', '11:102', '11:113', 'first'],
    ],
    [
      ['block', '4:89', '4:94', 'third'],
      ['nested', '5:85', '5:90', 'third'],
      ['array', '6:98', '6:103', 'third'],
      ['overwritten', '7:95', '7:100', 'third'],
      ['overwritten', '7:126', '7:131', 'other'],
      ['preserved', '8:117', '8:122', 'third'],
    ],
  );
});

test('joins initial and stored callbacks only on reachable loop entries', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
export function maybe(flag=false){const old={reset(){return 1},side:first};for(let i=0;i<(flag?1:0);i++){const x={go:(old.reset=third)}};return old.reset()}
export function several(flag=false){const old={reset:()=>1,side:first};for(let i=0;i<(flag?2:0);i++){const x={go:(old.reset=third)}};return old.reset()}
export function direct(flag=false){const old={reset:function(){return 1},side:first};for(let i=0;i<(flag?1:0);i++){old.reset=third};return old.reset()}
export function none(){const old={reset(){return 1},side:first};for(let i=0;i<0;i++){const x={go:(old.reset=third)}};return old.reset()}
export function always(flag=false){const old={reset(){return 1},side:first};for(let i=0;i<(flag?1:2);i++){const x={go:(old.reset=third)}};return old.reset()}
export function reverse(flag=false){const old={reset(){return 1},side:first};for(let i=2;i>(flag?1:2);--i){const x={go:(old.reset=third)}};return old.reset()}
export function initial(flag=false){const old={reset(){return 1},side:first};for(let i=1;i<(flag?1:0);i++){const x={go:(old.reset=third)}};return old.reset()}
export function inclusive(flag=false){const old={reset:first,side:first};for(let i=2;i<=(flag?2:1);i++){const x={go:(old.reset=third)}};return old.reset()}
export function replaced(flag=false){const old={reset:first,side:first};for(let i=0;i<(flag?1:0);i++){const x={go:(old.reset=third)};old.reset=other;};return old.reset()}
export function dead(){const old={reset:first,side:first};for(let i=0;i<0;i++){const x={go:(old.reset=third)}};return old.reset()}
export function live(){const old={reset:first,side:first};for(let i=0;i<1;i++){const x={go:(old.reset=third)}};return old.reset()}
export function shadow(flag=false){const old={reset(){return 1},side:first};for(let i=0;i<(flag?1:0);i++){const old={reset:first};const x={go:(old.reset=third)}};return old.reset()}`;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['maybe', '4:144', '4:155', 'third', { method: 'reset@3:45#0' }, '4:45'],
      ['several', '5:140', '5:151', ['third', 'several.reset@4:47'], undefined, '5:53'],
      ['direct', '6:139', '6:150', ['third', 'direct.reset@5:46'], undefined, '6:52'],
      ['none', '7:124', '7:135', undefined, { method: 'reset@6:34#0' }, '7:34'],
      ['always', '8:145', '8:156', 'third', undefined, '8:46'],
      ['reverse', '9:146', '9:157', 'third', { method: 'reset@8:47#0' }, '9:47'],
      ['initial', '10:146', '10:157', undefined, { method: 'reset@9:47#0' }, '10:47'],
      ['inclusive', '11:143', '11:154', ['first', 'third']],
      ['replaced', '12:158', '12:169', ['first', 'other']],
      ['dead', '13:118', '13:129', 'first'],
      ['live', '14:118', '14:129', 'third'],
      ['shadow', '15:169', '15:180', undefined, { method: 'reset@14:46#0' }, '15:46'],
    ],
    [
      ['maybe', '4:128', '4:133', 'third'],
      ['several', '5:124', '5:129', 'third'],
      ['direct', '6:125', '6:130', 'third'],
      ['none', '7:108', '7:113', 'third'],
      ['initial', '10:130', '10:135', 'third'],
      ['replaced', '12:125', '12:130', 'third'],
      ['dead', '13:102', '13:107', 'third'],
    ],
  );
});
test('keeps stores that reach the exit of a counted loop', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
export function early(flag=false){const old={reset:first,side:first};for(let i=0;i<(flag?2:0);i++){if(flag)break;old.reset=third};return old.reset()}
export function stopped(flag=false){const old={reset(){return 1},side:first};for(let i=0;i<(flag?2:0);i++){break;const x={go:(old.reset=third)}};return old.reset()}
export function commented(flag=false){const old={reset:first,side:first};for(let i=0;i<(flag?2:0);i++){if(flag)break /*hidden*/;old.reset=third};return old.reset()}
export function resumed(flag=false){const old={reset(){return 1},side:first};for(let i=0;i<(flag?2:0);i++){old.reset=third;continue;old.reset=other};return old.reset()}
export function prior(flag=false){const old={reset:first,side:first};for(let i=0;i<(flag?2:0);i++){old.reset=other;if(flag)break;const x={go:(old.reset=third)}};return old.reset()}
export function inverted(flag=false){const old={reset(){return 1},side:first};for(let i=0;i<(!flag?2:0);i++){if(!flag)break;old.reset=third};return old.reset()}
export function negated(flag=false){const old={reset:first,side:first};for(let i=0;i<(!flag?2:0);i++){if(flag)break;old.reset=third};return old.reset()}
export function opposite(flag=false){const old={reset:first,side:first};for(let i=0;i<(flag?2:0);i++){if(!flag)old.reset=third};return old.reset()}
export function second(flag=false){const old={reset(){return 1},side:first};for(let i=0;i<(flag?2:1);i++){if(flag)break;old.reset=third};return old.reset()}
export function shadowed(flag=false){const old={reset(){return 1},side:first};for(let i=0;i<(flag?2:0);i++){const flag=false;if(!flag)old.reset=third};return old.reset()}
export function fractional(){const old={reset:first,side:first};for(let i=.5;i<1;i++){const x={go:(old.reset=third)}};return old.reset()}
export function constant(){const old={reset:first,side:first};for(let i=0;i<(true?1:0);i++){const x={go:(old.reset=third)}};return old.reset()}
export function unselected(){const old={reset:first,side:first};for(let i=0;i<(false?1:0);i++){const x={go:(old.reset=third)}};return old.reset()}
export function counter(flag=false){const old={reset:first,side:first};for(let flag=0;flag<(flag?1:0);flag++){const x={go:(old.reset=third)}};return old.reset()}
export function counterNot(flag=false){const old={reset(){return 1},side:first};for(let flag=0;flag<(!flag?1:0);flag++){const x={go:(old.reset=third)}};return old.reset()}
export function counterTrue(flag=false){const old={reset(){return 1},side:first};for(let flag=1;flag<(flag?2:0);flag++){const x={go:(old.reset=third)}};return old.reset()}
export function counterZero(flag=false){const old={reset(){return 1},side:first};for(let flag=1;flag<(flag?1:0);flag++){const x={go:(old.reset=third)}};return old.reset()}
export function labelled(flag=false){const old={reset:first,side:first};for(let i=0;i<(flag?2:0);i++){label:{break label;}old.reset=third};return old.reset()}`;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['early', '4:137', '4:148', 'first'],
      ['stopped', '5:152', '5:163', undefined, { method: 'reset@4:47#0' }, '5:47'],
      ['commented', '6:152', '6:163', 'first'],
      ['resumed', '7:156', '7:167', 'third', { method: 'reset@6:47#0' }, '7:47'],
      ['prior', '8:168', '8:179', ['first', 'other']],
      ['inverted', '9:148', '9:159', undefined, { method: 'reset@8:48#0' }, '9:48'],
      ['negated', '10:140', '10:151', ['third', 'first']],
      ['opposite', '11:135', '11:146', 'first'],
      ['second', '12:144', '12:155', 'third', { method: 'reset@11:46#0' }, '12:46'],
      ['shadowed', '13:158', '13:169', 'third', { method: 'reset@12:48#0' }, '13:48'],
      ['fractional', '14:125', '14:136', 'third'],
      ['constant', '15:131', '15:142', 'third'],
      ['unselected', '16:134', '16:145', 'first'],
      ['counter', '17:149', '17:160', 'first'],
      ['counterNot', '18:159', '18:170', 'third', undefined, '18:50'],
      ['counterTrue', '19:159', '19:170', 'third', undefined, '19:51'],
      ['counterZero', '20:159', '20:170', undefined, { method: 'reset@19:51#0' }, '20:51'],
      ['labelled', '21:146', '21:157', ['first', 'third']],
    ],
    [
      ['early', '4:123', '4:128', 'third'],
      ['stopped', '5:136', '5:141', 'third'],
      ['commented', '6:138', '6:143', 'third'],
      ['resumed', '7:142', '7:147', 'other'],
      ['inverted', '9:134', '9:139', 'third'],
      ['opposite', '11:121', '11:126', 'third'],
      ['unselected', '16:118', '16:123', 'third'],
      ['counter', '17:133', '17:138', 'third'],
      ['counterZero', '20:143', '20:148', 'third'],
    ],
  );
});
test('preserves the prior callback when an initializer skips a member assignment', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
export function emptyArray(){const old={reset(){return 1},side:first};const x=false?[(old.reset=third)]:[];return old.reset()}
export function emptyObject(){const old={reset:function(){return 1},side:first};const x=false?{go:(old.reset=third)}:{};return old.reset()}
export function truthy(){const old={reset:()=>1,side:first};const x=1?first:(old.reset=third);return old.reset()}
export function shorted(){const old={reset(){return 1},side:first};const x=0&&(old.reset=third);return old.reset()}
export function before(flag=false){const old={reset(){return 1},side:first};const saved=false?(old.reset=third):first;if(flag)old.reset=other;return old.reset()}
export function after(flag=false){const old={reset:()=>1,side:first};if(flag)old.reset=other;const saved=false?(old.reset=third):first;return old.reset()}
export function afterLogical(flag=false){const old={reset:function(){return 1},side:first};if(flag)old.reset=other;const x=0&&(old.reset=third);return old.reset()}
export function beforeTernary(flag=false){const old={reset(){return 1},side:first};const x=1?first:(old.reset=third);if(flag)old.reset=other;return old.reset()}
export function indexed(flag=false){const old={reset(){return 1},side:first};const x=false?(old["reset"]=third):first;if(flag)old.reset=other;return old.reset()}
export function activeBefore(flag=false){const old={reset(){return 1},side:first};const x=true?(old.reset=third):first;if(flag)old.reset=other;return old.reset()}
export function activeAfter(flag=false){const old={reset(){return 1},side:first};if(flag)old.reset=other;const x=true?(old.reset=third):first;return old.reset()}
export function both(flag=false){const old={reset:first,side:first};if(flag)old.reset=other;const saved=false?(old.reset=third):first;if(!flag)old.reset=third;return old.reset()}
export function shadowed(){const old={reset(){return 1},side:first};{const old={reset:first};const x=1?other:(old.reset=third)};return old.reset()}
export function unrelated(){const old={reset:first,side:first};const saved=0&&(old.side=third);return old.reset()}`;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['emptyArray', '4:114', '4:125', undefined, { method: 'reset@3:40#0' }, '4:40'],
      ['emptyObject', '5:127', '5:138', 'emptyObject.reset@4:41', undefined, '5:47'],
      ['truthy', '6:101', '6:112', 'truthy.reset@5:36', undefined, '6:42'],
      ['shorted', '7:103', '7:114', undefined, { method: 'reset@6:37#0' }, '7:37'],
      ['before', '8:149', '8:160', 'other', { method: 'reset@7:46#0' }, '8:46'],
      ['after', '9:142', '9:153', ['other', 'after.reset@8:45'], undefined, '9:51'],
      [
        'afterLogical',
        '10:151',
        '10:162',
        ['other', 'afterLogical.reset@9:52'],
        undefined,
        '10:58',
      ],
      ['beforeTernary', '11:148', '11:159', 'other', { method: 'reset@10:53#0' }, '11:53'],
      ['indexed', '12:149', '12:160', 'other', { method: 'reset@11:47#0' }, '12:47'],
      ['activeBefore', '13:150', '13:161', ['third', 'other'], undefined, '13:52'],
      ['activeAfter', '14:149', '14:160', 'third', undefined, '14:51'],
      ['both', '15:166', '15:177', ['third', 'other']],
      ['shadowed', '16:135', '16:146', undefined, { method: 'reset@15:38#0' }, '16:38'],
      ['unrelated', '17:102', '17:113', 'first'],
    ],
    [
      ['emptyArray', '4:96', '4:101', 'third'],
      ['emptyObject', '5:109', '5:114', 'third'],
      ['truthy', '6:87', '6:92', 'third'],
      ['shorted', '7:89', '7:94', 'third'],
      ['before', '8:105', '8:110', 'third'],
      ['after', '9:122', '9:127', 'third'],
      ['afterLogical', '10:137', '10:142', 'third'],
      ['beforeTernary', '11:110', '11:115', 'third'],
      ['indexed', '12:105', '12:110', 'third'],
      ['shadowed', '16:120', '16:125', 'third'],
    ],
  );
});
test('uses immutable local tests without crossing mutable or shadowed declarations', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
export function hidden(){const old={reset(){return 1},side:first};const undefined=other;const x=undefined||(old.reset=third);return old.reset()}
export function numeric(){const old={reset:first,side:first};const NaN=third;const x=NaN||(old.reset=other);return old.reset()}
export function activate(){const old={reset:()=>1,side:first};const enabled=true;const x=enabled&&(old.reset=third);return old.reset()}
export function zero(){const old={reset:function(){return 1},side:first};const count=0;const x=count&&(old.reset=third);return old.reset()}
export function before(flag=false){{const flag=false;const old={reset(){return 1},side:first};if(flag)old.reset=other;const saved=false?(old.reset=third):first;return old.reset()}}
export function after(flag=false){{const flag=true;const old={reset:first,side:first};const saved=false?(old.reset=third):first;if(flag)old.reset=other;return old.reset()}}
export function compareAfter(){const old={reset(){return 1},side:first};const saved=false?(old.reset=third):first;if(first===third)old.reset=other;return old.reset()}
export function compareBefore(){const old={reset:first,side:first};if(first===first)old.reset=other;const saved=false?(old.reset=third):first;return old.reset()}
export function mutable(flag=false){const old={reset:first,side:first};let enabled=true;enabled=flag;const x=enabled&&(old.reset=third);return old.reset()}
export function captured(flag=false){let enabled=true;const set=()=>{enabled=flag};set();const old={reset:first,side:first};const x=enabled&&(old.reset=third);return old.reset()}
export function unknown(flag=false){const old={reset:first,side:first};const enabled=flag;const x=enabled||(old.reset=third);return old.reset()}
export function visible(flag=false){const enabled=false;{const old={reset:first,side:first};const enabled=flag;const x=enabled&&(old.reset=third);return old.reset()}}`;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['hidden', '4:132', '4:143', undefined, { method: 'reset@3:36#0' }, '4:36'],
      ['numeric', '5:115', '5:126', 'first'],
      ['activate', '6:123', '6:134', 'third', undefined, '6:44'],
      ['zero', '7:127', '7:138', 'zero.reset@6:34', undefined, '7:40'],
      ['before', '8:167', '8:178', undefined, { method: 'reset@7:64#0' }, '8:64'],
      ['after', '9:159', '9:170', 'other'],
      ['compareAfter', '10:154', '10:165', undefined, { method: 'reset@9:42#0' }, '10:42'],
      ['compareBefore', '11:149', '11:160', 'other'],
      ['mutable', '12:143', '12:154', ['first', 'third']],
      ['captured', '13:83', '13:88', 'captured.set@12:54', undefined, '13:64'],
      ['captured', '13:166', '13:177', ['first', 'third']],
      ['unknown', '14:132', '14:143', ['third', 'first']],
      ['visible', '15:153', '15:164', ['first', 'third']],
    ],
    [
      ['hidden', '4:118', '4:123', 'third'],
      ['numeric', '5:101', '5:106', 'other'],
      ['activate', '6:109', '6:114', 'third'],
      ['zero', '7:113', '7:118', 'third'],
      ['before', '8:112', '8:117', 'other'],
      ['after', '9:115', '9:120', 'third'],
      ['compareBefore', '11:129', '11:134', 'third'],
      ['compareAfter', '10:141', '10:146', 'other'],
      ['mutable', '12:129', '12:134', 'third'],
      ['captured', '13:152', '13:157', 'third'],
    ],
  );
});
test('keeps each initializer test at the point of its parameter assignment', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
export function enabled(flag=false){flag=true;const old={reset:first,side:first};if(flag)old.reset=other;const x=false?(old.reset=third):first;return old.reset()}
export function disabled(flag=false){flag=false;const old={reset(){return 1},side:first};const x=false?(old.reset=third):first;if(flag)old.reset=other;return old.reset()}
export function conditional(flag=false){if(flag)flag=false;const old={reset:()=>1,side:first};const x=false?(old.reset=third):first;if(flag)old.reset=other;return old.reset()}
export function inverse(flag=false){if(!flag)flag=true;const old={reset:function(){return 1},side:first};if(flag)old.reset=other;const x=false?(old.reset=third):first;return old.reset()}
export function before(flag=false){const old={reset(){return 1},side:first};flag=false;const x=false?(old.reset=third):first;if(flag)old.reset=other;return old.reset()}
export function between(flag=false){const old={reset:first,side:first};const x=false?(old.reset=third):first;flag=false;if(flag)old.reset=other;return old.reset()}
export function beforeActive(flag=false){const old={reset(){return 1},side:first};flag=true;const x=false?(old.reset=third):first;if(flag)old.reset=other;return old.reset()}
export function betweenActive(flag=false){const old={reset:first,side:first};const x=false?(old.reset=third):first;flag=true;if(flag)old.reset=other;return old.reset()}
export function negated(flag=false){flag=false;const old={reset(){return 1},side:first};const x=false?(old.reset=third):first;if(!flag)old.reset=other;return old.reset()}
export function self(flag=false){flag=flag;const old={reset:first,side:first};if(flag)old.reset=other;const x=false?(old.reset=third):first;return old.reset()}
export function inverted(flag=false){flag=!flag;const old={reset:first,side:first};const x=false?(old.reset=third):first;if(flag)old.reset=other;return old.reset()}
export function local(flag=false){flag=true;{const flag=false;const old={reset:first,side:first};const x=false?(old.reset=third):first;if(flag)old.reset=other;return old.reset()}}
export function dynamic(flag=false){const copy=flag;flag=copy;const old={reset:first,side:first};const x=false?(old.reset=third):first;if(flag)old.reset=other;return old.reset()}
export function braced(flag=false){const old={reset(){return 1},side:first};const x=false?(old.reset=third):first;if(flag){flag=false}if(flag)old.reset=other;return old.reset()}
export function priorBraced(flag=false){if(!flag){flag=true}const old={reset:first,side:first};const x=false?(old.reset=third):first;if(flag)old.reset=other;return old.reset()}
export function grouped(flag=false){const old={reset(){return 1},side:first};const x=false?(old.reset=third):first;(flag=false);if(flag)old.reset=other;return old.reset()}
export function active(flag=false){const old={reset:first,side:first};const x=true?(old.reset=third):first;if(flag){flag=false}if(flag)old.reset=other;return old.reset()}
export function partial(flag=false){flag=flag;const old={reset:first,side:first};const x=true?(old.reset=third):first;if(flag)old.reset=other;return old.reset()}`;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['enabled', '4:150', '4:161', 'other'],
      ['disabled', '5:158', '5:169', undefined, { method: 'reset@4:59#0' }, '5:59'],
      ['conditional', '6:163', '6:174', 'conditional.reset@5:70', undefined, '6:76'],
      ['inverse', '7:174', '7:185', 'other', undefined, '7:72'],
      ['before', '8:156', '8:167', undefined, { method: 'reset@7:46#0' }, '8:46'],
      ['between', '9:151', '9:162', 'first'],
      ['beforeActive', '10:161', '10:172', 'other', undefined, '10:52'],
      ['betweenActive', '11:156', '11:167', 'other'],
      ['negated', '12:158', '12:169', 'other', undefined, '12:58'],
      ['self', '13:147', '13:158', ['first', 'other']],
      ['inverted', '14:152', '14:163', ['other', 'first']],
      ['local', '15:166', '15:177', 'first'],
      ['dynamic', '16:166', '16:177', ['first', 'other']],
      ['braced', '17:165', '17:176', undefined, { method: 'reset@16:46#0' }, '17:46'],
      ['priorBraced', '18:164', '18:175', 'other'],
      ['grouped', '19:159', '19:170', undefined, { method: 'reset@18:47#0' }, '19:47'],
      ['active', '20:158', '20:169', 'third'],
      ['partial', '21:149', '21:160', ['third', 'other']],
    ],
    [
      ['enabled', '4:130', '4:135', 'third'],
      ['disabled', '5:145', '5:150', 'other'],
      ['conditional', '6:150', '6:155', 'other'],
      ['inverse', '7:154', '7:159', 'third'],
      ['before', '8:143', '8:148', 'other'],
      ['between', '9:138', '9:143', 'other'],
      ['beforeActive', '10:117', '10:122', 'third'],
      ['betweenActive', '11:102', '11:107', 'third'],
      ['negated', '12:113', '12:118', 'third'],
      ['self', '13:127', '13:132', 'third'],
      ['inverted', '14:108', '14:113', 'third'],
      ['local', '15:153', '15:158', 'other'],
      ['dynamic', '16:153', '16:158', 'other'],
      ['braced', '17:152', '17:157', 'other'],
      ['priorBraced', '18:120', '18:125', 'third'],
      ['grouped', '19:146', '19:151', 'other'],
      ['active', '20:145', '20:150', 'other'],
      ['partial', '21:105', '21:110', 'third'],
    ],
  );
});
test('applies member assignments before the condition tests the last comma operand', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
export function dead(){const old={reset(){return 1},side:first};const x=(old.reset=other,false)?(old.reset=third):first;return old.reset()}
export function active(){const old={reset:first,side:first};const x=(old.reset=other,true)?(old.reset=third):first;return old.reset()}
export function reverse(){const old={reset:function(){return 1},side:first};const x=(old.reset=other,true)?first:(old.reset=third);return old.reset()}
export function wrapped(){const old={reset(){return 1},side:first};const x=(((old.reset=other)),(false))?(old.reset=third):first;return old.reset()}
export function all(){const old={reset:first,side:first};const x=(old.reset=other,old.reset=third,false)?(old.reset=first):other;return old.reset()}
export function and(){const old={reset:()=>1,side:first};const x=(old.reset=other,0)&&(old.reset=third);return old.reset()}
export function or(){const old={reset:first,side:first};const x=(old.reset=other,1)||(old.reset=third);return old.reset()}
export function andTaken(){const old={reset:function(){return 1},side:first};const x=(old.reset=other,1)&&(old.reset=third);return old.reset()}
export function orTaken(){const old={reset:()=>1,side:first};const x=(old.reset=other,0)||(old.reset=third);return old.reset()}
export function before(flag=false){const old={reset:first,side:first};if(flag)old.reset=third;const x=(old.reset=other,false)?(old.reset=third):first;return old.reset()}
export function after(flag=false){const old={reset:first,side:first};const x=(old.reset=other,false)?(old.reset=third):first;if(flag)old.reset=third;return old.reset()}
export function computed(){const old={reset(){return 1},side:first};const x=(old["reset"]=other,false)?(old["reset"]=third):first;return old.reset()}
export function sibling(){const old={reset(){return 1},side:first};const x=(old.side=other,false)?(old.reset=third):first;return old.reset()}
export function uncertain(flag=false){const old={reset:first,side:first};const x=(old.reset=other,flag)?(old.reset=third):first;return old.reset()}
export function bound(){const selected=false;const old={reset:first,side:first};const x=(old.reset=other,selected)?(old.reset=third):first;return old.reset()}`;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['dead', '4:127', '4:138', 'other', undefined, '4:34'],
      ['active', '5:122', '5:133', 'third'],
      ['reverse', '6:138', '6:149', 'other', undefined, '6:43'],
      ['wrapped', '7:136', '7:147', 'other', undefined, '7:37'],
      ['all', '8:136', '8:147', 'third'],
      ['and', '9:111', '9:122', 'other', undefined, '9:39'],
      ['or', '10:110', '10:121', 'other'],
      ['andTaken', '11:131', '11:142', 'third', undefined, '11:44'],
      ['orTaken', '12:115', '12:126', 'third', undefined, '12:43'],
      ['before', '13:157', '13:168', 'other'],
      ['after', '14:156', '14:167', ['other', 'third']],
      ['computed', '15:137', '15:148', 'other', undefined, '15:38'],
      ['sibling', '16:129', '16:140', undefined, { method: 'reset@15:37#0' }, '16:37'],
      ['uncertain', '17:135', '17:146', ['other', 'third']],
      ['bound', '18:146', '18:157', 'other'],
    ],
    [
      ['dead', '4:107', '4:112', 'third'],
      ['active', '5:79', '5:84', 'other'],
      ['reverse', '6:124', '6:129', 'third'],
      ['wrapped', '7:116', '7:121', 'third'],
      ['all', '8:76', '8:81', 'other'],
      ['and', '9:97', '9:102', 'third'],
      ['or', '10:96', '10:101', 'third'],
      ['andTaken', '11:96', '11:101', 'other'],
      ['orTaken', '12:80', '12:85', 'other'],
      ['before', '13:137', '13:142', 'third'],
      ['after', '14:112', '14:117', 'third'],
      ['computed', '15:117', '15:122', 'third'],
      ['sibling', '16:109', '16:114', 'third'],
      ['uncertain', '17:92', '17:97', 'other'],
      ['bound', '18:126', '18:131', 'third'],
    ],
  );
});
test('excludes the old callback only when every arm writes the same property', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function dynamic(flag=false){const box={go:first};if(flag)box.go=active;else box.go=spare;return box.go()}
export function balanced(flag=false){const box={go:first};if(flag){box.go=active}else{box.go=active}return box.go()}
export function prior(flag=false){const box={go:first};const f=box.go;if(flag)box.go=active;else box.go=spare;return f()}
export function sibling(flag=false){const box={go:first,x:spare};if(flag)box.go=active;else box.x=spare;return box.go()}
export function shadow(flag=false){const box={go:first};if(flag)box.go=active;else{const box={go:active};box.go=spare}return box.go()}
export function guarded(flag=false){const box={go:first};if(flag)box.go=active;return box.go()}
export function later(flag=false){const box={go:first};if(flag)box.go=active;else box.go=spare;box.go=first;return box.go()}
export function previous(flag=false){const box={go:first};box.go=active;if(flag)box.go=spare;else box.go=first;return box.go()}
export function same(flag=false){const box={go:first};if(flag)box.go=active;else box.go=active;return box.go()}
export function nested(flag=false){const box={go:first};if(flag){if(true)box.go=active}else box.go=spare;return box.go()}
export function skipped(flag=false){const box={go:first};if(flag){if(false)box.go=active}else box.go=spare;return box.go()}
export function other(flag=false){const box={go:first};const peer={go:spare};if(flag)box.go=active;else peer.go=spare;return box.go()}
export function grouped(flag=false){const box={go:first};if(flag)box['go']=active;else box.go=((spare));return box.go()}
export function testRead(flag=false){const box={go:first};if(box.go()&&flag)box.go=active;else box.go=spare;return box.go()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['dynamic', '4:104', '4:112', ['active', 'spare']],
    ['balanced', '5:107', '5:115', 'active'],
    ['prior', '6:117', '6:120', 'first'],
    ['sibling', '7:111', '7:119', ['first', 'active']],
    ['shadow', '8:125', '8:133', ['first', 'active']],
    ['guarded', '9:86', '9:94', ['first', 'active']],
    ['later', '10:115', '10:123', 'first'],
    ['previous', '11:118', '11:126', ['first', 'spare']],
    ['same', '12:102', '12:110', 'active'],
    ['nested', '13:112', '13:120', ['active', 'spare']],
    ['skipped', '14:114', '14:122', ['first', 'spare']],
    ['other', '15:125', '15:133', ['first', 'active']],
    ['grouped', '16:111', '16:119', ['active', 'spare']],
    ['testRead', '17:61', '17:69', 'first'],
    ['testRead', '17:115', '17:123', ['active', 'spare']],
  ]);
});

test('keeps one function read for each assignment to a grouped property', async () => {
  const source = `function run(){}
function other(){}
function grouped(this:{run:typeof run,other:typeof other}){
 ((this)['run'])=run
 ;((this.run)=(other))
 ;((this.other))=((run))
}
export function repeated(){
 const box={run,other}
 ;(box.run)=run
 ;(box['run'])=(run)
 ;(box[Math.random()?'run':'other'])=other
 box.run=run
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replaceAll(
      /function (\w+)\(this:(\{[^}]+\})\)/g,
      '/** @this {$2} */ function $1()',
    ),
  };
  await assertCachedValues(files, [], 18, [
    ['5:15', '5:20', '2:0', '5:14', '5:21'],
    ['6:19', '6:22', '1:0', '6:17', '6:24'],
    ['11:16', '11:19', '1:0', '11:15', '11:20'],
  ]);
});

test('applies grouped writes only to the selected receiver at the call', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function direct(){const box={go:first};(box.go)=active;return box.go()}
export function indexed(){const box={go:first};((box['go']))=active;return box.go()}
export function grouped(){const box={go:first};((box).go)=(active);return box.go()}
export function saved(){const box={go:first};const key='go';(box[key])=active;return box.go()}
export function before(){const box={go:first};const prior=box.go();(box.go)=active;return prior}
export function sibling(){const box={go:first};const peer={go:spare};(peer.go)=active;return box.go()}
export function same(){const box={first};(box.first)=first;return box.first()}
export function latest(){const box={go:first};(box.go)=active;(box.go)=spare;return box.go()}
export function plain(){const box={go:first};box.go=active;return box.go()}
export function lexical(){let fn=first;(fn)=active;return fn()}`;
  const files = { 'typed.ts': source, 'plain.js': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    const changed = ['direct', 'indexed', 'grouped', 'saved', 'plain', 'lexical'];
    return [
      ...changed.map((caller) => fn + caller + ' -> ' + fn + 'active'),
      fn + 'before -> ' + fn + 'first',
      fn + 'sibling -> Property:' + file + ':sibling.go@8:37',
      fn + 'sibling -> ' + fn + 'first',
      fn + 'same -> ' + fn + 'first',
      fn + 'latest -> ' + fn + 'spare',
    ];
  });
  await assertCachedValues(files, expected, 40, [['6:59', '6:65', '2:0', '6:58', '6:66']]);
});

test('tracks full assignment spans for asserted static callbacks', async () => {
  const source = `function first(){return 1}
function next(){return 2}
class Direct { static read(){return 0} }
class Wrapped { static read(){return 0} }
class Bracket { static read(){return 0} }
class Other { static read(){return 0} static run(){return 1} }
export function direct(){
 (Direct.read)=next as typeof first
 return Direct.read()
}
export function grouped(){
 ((Wrapped.read))=((next satisfies typeof first))
 return Wrapped.read()
}
export function indexed(){
 ((Bracket['read'])=(next!))
 return Bracket.read()
}
export function decoy(){
 (Other.run)=next
 return Other.read()
}`;
  const fn = 'Function:typed.ts:';
  await assertCachedValues(
    { 'typed.ts': source },
    [
      ...['direct', 'grouped', 'indexed'].map((caller) => fn + caller + ' -> ' + fn + 'next'),
      fn + 'decoy -> Method:typed.ts:Other.read#0',
    ],
    4,
    [
      ['8:15', '8:19', '2:0', '8:15', '8:35'],
      ['12:20', '12:24', '2:0', '12:18', '12:49'],
      ['16:21', '16:25', '2:0', '16:20', '16:27'],
    ],
  );
});

test('tracks own bind writes and block-local callbacks through private copies', async () => {
  const source = `function first(){return 1}
function second(){return 2}
function third(){return 3}
export function hidden(){const root={run:first};const copy=root;copy.run.bind=()=>third;const fn=root.run.bind(null);return fn()}
export function same(){const root={run:first,other:first};const copy=root;copy.other.bind=()=>third;const fn=root.run.bind(null);return fn()}
export function bracket(){const root={run:first};const copy=root;copy['run']['bind']=()=>third;const fn=root.run.bind(null);return fn()}
export function prior(){const root={run:first};const copy=root;const fn=root.run.bind(null);copy.run.bind=()=>third;return fn()}
export function fresh(){const root={run:first};const copy=root;copy.run.bind=()=>third;copy.run=second;const fn=root.run.bind(null);return fn()}
export function peer(){const root={run:first,other:second};const copy=root;copy.other.bind=()=>third;const fn=root.run.bind(null);return fn()}
export function local(){const root={run:first};const copy=root;{const second=third;copy.run=second;const saved=copy.run;return saved()}}
export function maybe(flag=false){const root={run:first};const copy=root;{if(flag)copy.run=second;const saved=copy.run;return saved()}}`;
  const files = { 'typed.ts': source, 'plain.js': source };
  const calls = [
    ['hidden', '4:124', '4:128'],
    ['same', '5:136', '5:140'],
    ['bracket', '6:131', '6:135'],
    ['prior', '7:123', '7:127', 'first'],
    ['fresh', '8:139', '8:143', 'second'],
    ['peer', '9:137', '9:141', 'first'],
    ['local', '10:127', '10:134', 'third'],
    ['maybe', '11:126', '11:133'],
  ] as const;
  await assertInitialCallbackCalls(files, calls);
});

test('withholds a stale callback after an unresolved computed write', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function possible(flag=false){const box={go:first,other:spare};box[flag?'go':'other']=active;return box.go()}
export function grouped(flag=false){const box={go:first,other:spare};(box[flag?'go':'other'])=active;return box.go()}
export function variable(flag=false){const box={go:first,other:spare};const key=flag?'go':'other';box[key]=active;return box.go()}
export function copy(flag=false){const box={go:first,other:spare};const peer=box;peer[flag?'go':'other']=active;return box.go()}
export function sibling(flag=false){const box={go:first,other:spare};const peer=box;box[flag?'go':'other']=active;return peer.go()}
export function read(flag=false){const box={go:first,other:spare};box[flag?'go':'other']=active;const fn=box.go;return fn()}
export function before(flag=false){const box={go:first,other:spare};const result=box.go();box[flag?'go':'other']=active;return result}
export function indexed(flag=false){const box={go:first,other:spare};box[flag?'go':'other']=active;return box['go']()}
export function latest(flag=false){const box={go:first,other:spare};box[flag?'go':'other']=active;box.go=spare;return box.go()}
export function last(flag=false){const box={go:first,other:spare};box.go=spare;box[flag?'go':'other']=active;return box.go()}
export function local(){const box={go:first,other:spare};const key='go';box[key]=active;return box.go()}
export function keep(){const box={go:first,other:spare};const key='other';box[key]=active;return box.go()}
export function never(flag=false){const box={go:first,other:spare};function defer(){box[flag?'go':'other']=active}return box.go()}
export function unrelated(flag=false){const box={go:first,other:spare,x:spare};box[flag?'other':'x']=active;return box.go()}
export function prior(flag=false){const box={go:first,other:spare};box[flag?'go':'other']=active;box.go=spare;const a=box.go();box[flag?'go':'other']=first;return a}
export function priorLatest(flag=false){const box={go:first,other:spare};box[flag?'go':'other']=active;box.go=spare;box.other=first;return box.go()}
export function repeated(flag=false){const box={go:first,other:spare};box[flag?'go':'other']=active;box.go=spare;box[flag?'go':'other']=first;return box.go()}
export function byCondition(flag=false){const box={go:first,other:spare,x:spare};const key=flag?'other':'x';box[key]=active;return box.go()}
export function unused(flag=false){const box={go:first,other:spare};const skip=()=>{box[flag?'go':'other']=active};return box.go()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['possible', '4:107', '4:115', ['first', 'active']],
    ['grouped', '5:108', '5:116', ['first', 'active']],
    ['variable', '6:121', '6:129', ['first', 'active']],
    ['copy', '7:119', '7:127', ['first', 'active']],
    ['sibling', '8:121', '8:130', ['first', 'active']],
    ['read', '9:119', '9:123', ['first', 'active']],
    ['before', '10:81', '10:89', 'first'],
    ['indexed', '11:106', '11:117', ['first', 'active']],
    ['latest', '12:118', '12:126', 'spare'],
    ['last', '13:116', '13:124', ['spare', 'active']],
    ['local', '14:95', '14:103', 'active'],
    ['keep', '15:97', '15:105', 'first'],
    ['never', '16:121', '16:129', 'first'],
    ['unrelated', '17:115', '17:123', 'first'],
    ['prior', '18:118', '18:126', 'spare'],
    ['priorLatest', '19:139', '19:147', 'spare'],
    ['repeated', '20:149', '20:157'],
    ['byCondition', '21:131', '21:139', 'first'],
    ['unused', '22:122', '22:130', 'first'],
  ]);
});

test('tracks the callable written by a destructured property assignment', async () => {
  const source = `function first(){return 1}
function second(){return 2}
function third(){return 3}
export function direct(){const x={run:first};({newRun:x.run}={newRun:second});return x.run()}
export function before(){const x={run:first};const y=x.run();({newRun:x.run}={newRun:second});return y}
export function afterCopy(){const x={run:first};const copy=x;({newRun:copy.run}={newRun:second});return x.run()}
export function copyAfter(){const x={run:first};const copy=x;({newRun:x.run}={newRun:second});return copy.run()}
export function quoted(){const x={run:first};({'next':x['run']}={'next':second});return x['run']()}
export function shorthand(){const x={run:first};({second:x.run}={second});return x.run()}
export function sibling(){const x={run:first,other:third};({second:x.other}={second});return x.run()}
export function indexed(){const x={run:first};const key='run';({newRun:x[key]}={newRun:second});return x.run()}
export function indexedRead(){const x={run:first};const key='run';({newRun:x.run}={newRun:second});return x[key]()}
export function indirect(flag=false){const x={run:first,other:third};const key=flag?'run':'other';({newRun:x[key]}={newRun:second});return x.run()}
export function conditional(flag=false){const x={run:first};if(flag)({newRun:x.run}={newRun:second});return x.run()}
export function uncertainNext(flag=false){const x={run:first};({newRun:x.run}={newRun:second});if(flag)x.run=third;return x.run()}
export function later(){const x={run:first};({newRun:x.run}={newRun:second});x.run=third;return x.run()}
export function earlier(){const x={run:first};x.run=third;({newRun:x.run}={newRun:second});return x.run()}
export function deferred(){const x={run:first};function set(){({newRun:x.run}={newRun:second})}return x.run()}
export function stableKey(){const x={run:first};const key='run';({newRun:x[key]}={newRun:second});const y=x.run;return y()}
export function inactive(){const x={run:first};if(false)({newRun:x.run}={newRun:second});return x.run()}
export function reassignSecond(){const x={run:first};let next=second;({newRun:x.run}={newRun:next});next=third;return x.run()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['direct', '4:85', '4:92', 'second'],
    ['before', '5:53', '5:60', 'first'],
    ['afterCopy', '6:104', '6:111', 'second'],
    ['copyAfter', '7:101', '7:111', 'second'],
    ['quoted', '8:88', '8:98', 'second'],
    ['shorthand', '9:81', '9:88', 'second'],
    ['sibling', '10:93', '10:100', 'first'],
    ['indexed', '11:103', '11:110', 'second'],
    ['indexedRead', '12:106', '12:114', 'second'],
    ['indirect', '13:139', '13:146'],
    ['conditional', '14:108', '14:115'],
    ['uncertainNext', '15:122', '15:129'],
    ['later', '16:96', '16:103', 'third'],
    ['earlier', '17:98', '17:105', 'second'],
    ['deferred', '18:102', '18:109', 'first'],
    ['stableKey', '19:119', '19:122', 'second'],
    ['inactive', '20:96', '20:103', 'first', 'run@19:36'],
    ['reassignSecond', '21:118', '21:125', 'second'],
  ]);
});

test('resolves a single array slot write and withholds ambiguous member calls', async () => {
  const source = `function first(){return 1}
function second(){return 2}
function third(){return 3}
export function list(){const x={run:first};[x.run]=[second];return x.run()}
export function read(){const x={run:first};[x.run]=[second];const f=x.run;return f()}
export function listKey(){const x={run:first};const key='run';[x[key]]=[second];return x.run()}
export function quoted(){const x={run:first};[x['run']]=[second];return x.run()}
export function copy(){const x={run:first};const c=x;[c.run]=[second];return x.run()}
export function grouped(){const x={run:first};([x.run]=[second]);return x.run()}
export function conditional(flag=false){const x={run:first};if(flag)[x.run]=[second];return x.run()}
export function indirect(flag=false){const x={run:first,other:third};[x[flag?'run':'other']]=[second];return x.run()}
export function inactive(){const x={run:first};if(false)[x.run]=[second];return x.run()}
export function deferred(){const x={run:first};function skip(){[x.run]=[second]}return x.run()}
export function later(){const x={run:first};[x.run]=[second];x.run=third;return x.run()}
export function earlier(){const x={run:first};x.run=third;[x.run]=[second];return x.run()}
export function sibling(){const x={run:first,other:third};[x.other]=[second];return x.run()}
export function uncertain(flag=false){const x={run:first};[x.run]=[second];if(flag)x.run=third;return x.run()}
export function defaulted(flag=false){const x={run:first};[x.run=third]=[flag?second:undefined];return x.run()}
export function skipped(flag=false){const x={run:first};[,x.run]=[third,flag?second:first];return x.run()}
export function spread(flag=false){const x={run:first};[x.run]=[...flag?[second]:[third]];return x.run()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['list', '4:67', '4:74', 'second'],
    ['read', '5:81', '5:84', 'second'],
    ['listKey', '6:87', '6:94', 'second'],
    ['quoted', '7:72', '7:79', 'second'],
    ['copy', '8:77', '8:84', 'second'],
    ['grouped', '9:72', '9:79', 'second'],
    ['conditional', '10:92', '10:99'],
    ['indirect', '11:109', '11:116'],
    ['inactive', '12:80', '12:87', 'first', 'run@11:36'],
    ['deferred', '13:87', '13:94', 'first'],
    ['later', '14:80', '14:87', 'third'],
    ['earlier', '15:82', '15:89', 'second'],
    ['sibling', '16:84', '16:91', 'first'],
    ['uncertain', '17:102', '17:109'],
    ['defaulted', '18:103', '18:110'],
    ['skipped', '19:98', '19:105'],
    ['spread', '20:97', '20:104'],
  ]);
});

test('keeps a computed store on its selected key instead of the receiver', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function destructure(flag=false){const box={go:first,x:spare};box[flag?'go':'x']=active;const {go}=box;return go()}
export function bracket(flag=false){const box={go:first,x:spare};box[flag?'go':'x']=active;const {['go']:f}=box;return f()}
export function alias(flag=false){const box={go:first,x:spare};box[flag?'go':'x']=active;const {go:f}=box;return f()}
export function conditional(flag=false){const box={go:first,x:spare};const key=flag?'go':'x';box[key]=active;const {go}=box;return go()}
export function grouped(flag=false){const box={go:first,x:spare};(box[flag?'go':'x'])=active;const {go}=box;return go()}
export function viaCopy(flag=false){const box={go:first,x:spare};const peer=box;peer[flag?'go':'x']=active;const {go}=peer;return go()}
export function direct(){const box={go:first,x:spare};box['go']=active;return box.go()}
export function named(){const box={go:first,x:spare};const key='go';box[key]=active;return box.go()}
export function same(){const box={go:first,x:spare};box[true?'go':'x']=active;return box.go()}
export function sibling(){const box={go:first,x:spare};box['x']=active;return box.go()}
export function saved(){const box={go:first,x:spare};box['go']=active;const f=box.go;return f()}
export function local(){const box={go:first,x:spare};const key='go';box[key]=active;const f=box.go;return f()}
export function sameFalse(){const box={go:first,x:spare};box[false?'go':'x']=active;return box.go()}
export function group(){const box={go:first,x:spare};((box.go)=active);return box.go()}
export function prior(flag=false){const box={go:first,x:spare};box[flag?'go':'x']=active;((box.go)=spare);return box.go()}
export function typedKey(){const box={go:first,x:spare};const flag=true;box[flag?'go':'x']=active;return box.go()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['destructure', '4:117', '4:121'],
    ['bracket', '5:119', '5:122'],
    ['alias', '6:113', '6:116'],
    ['conditional', '7:131', '7:135'],
    ['grouped', '8:115', '8:119'],
    ['viaCopy', '9:130', '9:134'],
    ['direct', '10:78', '10:86', 'active'],
    ['named', '11:91', '11:99', 'active'],
    ['same', '12:85', '12:93', 'active'],
    ['sibling', '13:78', '13:86', 'first'],
    ['saved', '14:92', '14:95', 'active'],
    ['local', '15:106', '15:109', 'active'],
    ['sameFalse', '16:91', '16:99', 'first'],
    ['group', '17:78', '17:86', 'active'],
    ['prior', '18:113', '18:121', 'spare'],
    ['typedKey', '19:105', '19:113', 'active'],
  ]);
});

test('resolves object spreads in source order across explicit data properties', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function distinct(){const box={go:first};box.go=active;const copy={other:spare,...box};return copy.go()}
export function between(){const box={go:spare};box.go=active;const other={x:spare};const copy={...box,go:first,...other};return copy.go()}
export function peer(){const box={go:first};box.go=active;const other={x:spare};const copy={...other,other:spare,...box};return copy.go()}
export function original(){const box={go:first};const copy={other:spare,...box};return copy.go()}
export function saved(){const box={go:first};box.go=active;const copy={other:spare,...box};const f=copy.go;return f()}
export function unknown(flag=false){const box={go:first};if(flag)box.go=active;const copy={other:spare,...box};return copy.go()}
export function latest(){const box={go:first};box.go=active;const copy={...box,go:first};return copy.go()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['distinct', '4:101', '4:110', 'active'],
    ['between', '5:128', '5:137', 'first', 'go@4:102'],
    ['peer', '6:128', '6:137', 'active'],
    ['original', '7:87', '7:96', 'first'],
    ['saved', '8:114', '8:117', 'active'],
    ['unknown', '9:118', '9:127'],
    ['latest', '10:96', '10:105', 'first', 'go@9:79'],
  ]);
});

test('uses the spread declaration when it replaces an explicit JavaScript property', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function replaced(){const box={go:first};box.go=active;const copy={go:spare,...box};return copy.go()}`;
  const caller = 'Function:plain.js:replaced';
  const targets = ['Function:plain.js:active', 'Property:plain.js:replaced.go@3:38'];
  await assertCachedCalls(
    { 'plain.js': source },
    targets.map((target) => caller + ' -> ' + target),
    ({ graph }) => {
      for (const target of targets) {
        const id = 'rel:CALLS:' + caller + '->' + target + ':4:98:4:107';
        assert.ok(graph.getRelationship(id), id);
      }
      // The explicit initializer still reads spare before the spread overwrites it.
      const read = 'rel:USES:' + caller + '->Function:plain.js:spare:4:77:4:82';
      assert.ok(graph.getRelationship(read), read);
    },
  );
});

test('snapshots a private data property at the spread or field read', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function spread(){const box={go:first};box.go=active;const copy={...box};return copy.go()}
export function grouped(){const box={go:first};((box.go)=active);const copy={...box};return copy.go()}
export function explicit(){const box={go:first};box.go=active;const copy={go:box.go};return copy.go()}
export function renamed(){const box={go:first};box.go=active;const copy={run:box.go};return copy.run()}
export function quoted(){const box={go:first};box['go']=active;const copy={go:box['go']};return copy.go()}
export function local(){const box={go:first};const key='go';box[key]=active;const copy={...box};return copy.go()}
export function later(){const box={go:first};const copy={...box};box.go=active;return copy.go()}
export function between(){const box={go:first};box.go=active;const copy={...box};box.go=spare;return copy.go()}
export function sibling(){const box={go:first,x:spare};box.x=active;const copy={...box};return copy.go()}
export function uncertain(flag=false){const box={go:first,x:spare};box[flag?'go':'x']=active;const copy={...box};return copy.go()}
export function possible(flag=false){const box={go:first};if(flag)box.go=active;const copy={go:box.go};return copy.go()}
export function ordered(flag=false){const box={go:first,x:spare};box[flag?'go':'x']=active;box.go=spare;const copy={...box};return copy.go()}
export function retained(){const box={go:first};box.go=active;const copy={...box};const call=copy.go;return call()}
export function control(){const box={go:first};const copy={run:box.go};return copy.run()}
export function twice(){const box={go:first};box.go=active;const copy={...box,...box};return copy.go()}
export function earlier(){const box={go:first};box.go=active;const old={...box};box.go=spare;const fresh={...box};return old.go()}
export function latest(){const box={go:first};box.go=active;const old={...box};box.go=spare;const fresh={...box};return fresh.go()}
export function shadow(){const box={go:first};box.go=active;const copy={...box};{function active(){return 0}return copy.go()}}
export function guarded(flag=false){const box={get x(){if(flag)this.go=spare;return this.go},go:first};box.go=active;const copy={...box};return copy.go()}
export function ambiguous(flag=false){const box={go:first,x:spare};box.go=active;const copy={go:box[flag?'go':'x']};return copy.go()}
export function nested(){const box={go:first,x:spare};const key='go';box[key]=active;const copy={go:box[key]};return copy.go()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['spread', '4:87', '4:96', 'active'],
    ['grouped', '5:92', '5:101', 'active'],
    ['explicit', '6:92', '6:101', 'active', 'go@5:74'],
    ['renamed', '7:92', '7:102', 'active', 'run@6:73'],
    ['quoted', '8:96', '8:105', 'active', 'go@7:75'],
    ['local', '9:103', '9:112', 'active'],
    ['later', '10:86', '10:95', 'first'],
    ['between', '11:101', '11:110', 'active'],
    ['sibling', '12:95', '12:104', 'first'],
    ['uncertain', '13:120', '13:129'],
    ['possible', '14:110', '14:119'],
    ['ordered', '15:131', '15:140', 'spare'],
    ['retained', '16:108', '16:114', 'active'],
    ['control', '17:78', '17:88', 'first', 'run@16:59'],
    ['twice', '18:93', '18:102', 'active'],
    ['earlier', '19:121', '19:129', 'active'],
    ['latest', '20:120', '20:130', 'spare'],
    ['shadow', '21:115', '21:124', 'active'],
    ['guarded', '22:144', '22:153'],
    ['ambiguous', '23:123', '23:132'],
    ['nested', '24:117', '24:126', 'active', 'go@23:97'],
  ]);
});

function calledMemberId(file: string, caller: string, field: string | { method: string }) {
  return typeof field === 'string'
    ? 'Property:' + file + ':' + caller + '.' + field
    : 'Method:' + file + ':' + caller + '.' + field.method;
}

type CallbackTarget = string | readonly string[] | { local: string };

// Direct local calls are aggregated by caller and target. The compiler
// still checks every span. Callback edges also carry the span in their ID.
function callbackTargets(target: CallbackTarget, start: string, end: string) {
  if (typeof target === 'object' && 'local' in target) return { names: [target.local], suffix: '' };
  return { names: typeof target === 'string' ? [target] : target, suffix: ':' + start + ':' + end };
}

async function assertInitialCallbackCalls(
  files: Record<string, string>,
  calls: readonly (readonly [
    caller: string,
    start: string,
    end: string,
    target?: CallbackTarget,
    property?: string | { method: string },
    signature?: string,
  ])[],
  reads: readonly (readonly [caller: string, start: string, end: string, target: string])[] = [],
) {
  // The compiler keeps the initial signature even when a write replaces
  // its value. Check graph targets and spans independently at each use.
  const signatures = await choiceSignatures(files);
  const expected: string[] = [];
  const spans: string[] = [];
  for (const file of Object.keys(files)) {
    assert.deepEqual(
      signatures
        .filter((site) => site.file === file)
        .map(({ start, end, target }) => [start, end, target]),
      calls.map(([, start, end, , , signature = '1:0']) => [start, end, file + '#' + signature]),
    );
    const fn = 'Function:' + file + ':';
    reads.forEach(([caller, start, end, target]) => {
      spans.push('rel:USES:' + fn + caller + '->' + fn + target + ':' + start + ':' + end);
    });
    for (const [caller, start, end, target, property] of calls) {
      if (property) {
        const member = calledMemberId(file, caller, property);
        expected.push(fn + caller + ' -> ' + member);
        spans.push('rel:CALLS:' + fn + caller + '->' + member + ':' + start + ':' + end);
      }
      if (!target) continue;
      const { names, suffix } = callbackTargets(target, start, end);
      for (const name of names) {
        expected.push(fn + caller + ' -> ' + fn + name);
        spans.push('rel:CALLS:' + fn + caller + '->' + fn + name + suffix);
      }
    }
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const id of spans) assert.ok(graph.getRelationship(id), id);
  });
}

test('binds a saved receiver callback at the proved method invocation', async () => {
  const source = (receiver: string) => `function first(){return 1}
function save(){return 2}
function print(){return 3}
function action(){return 4}
export function direct(){
  /** @this {{click:typeof first}} */ function setup(${receiver}){
    const self=this;
    const action=self.click;
    return action()
  }
  const button={click:save,setup};
  return button.setup()
}
export function held(){
  /** @this {{click:typeof first}} */ function setup(${receiver}){
    const self=this;
    const action=self.click;
    return action()
  }
  let button={click:print,setup};
  const old=button;
  function run(){old.setup()}
  run();
  button={click:old.click,setup};
  return button.click()
}
export function shadow(){
  /** @this {{click:typeof first}} */ function setup(${receiver}){
    const self=this;
    const action=self.click;
    const save=print;
    return action()
  }
  const button={click:save,setup};
  return button.setup()
}
export function competing(){
  /** @this {{click:typeof first}} */ function setup(${receiver}){
    const self=this;
    const action=self.click;
    return action()
  }
  const left={click:save,setup};
  const right={click:print,setup};
  left.setup();
  return right.setup()
}
export function uncalled(){
  /** @this {{click:typeof first}} */ function setup(${receiver}){
    const self=this;
    const action=self.click;
    return action()
  }
  const button={click:save,setup};
  return button.click()
}
export function changed(){
  /** @this {{click:typeof first}} */ function setup(${receiver}){
    const self=this;
    const action=self.click;
    return action()
  }
  const button={click:save,setup};
  button.setup();
  button.click=print;
  return button.click()
}`;
  // The type of this.click supplies the signature at each action() call.
  // Only a proved invocation on one receiver supplies the implementation.
  await assertInitialCallbackCalls(
    { 'typed.ts': source('this:{click:typeof first}'), 'plain.js': source('') },
    [
      ['direct.setup@5:38', '9:11', '9:19', 'save'],
      ['direct', '12:9', '12:23', 'direct.setup@5:38', 'setup@10:27', '6:38'],
      ['held.setup@14:38', '18:11', '18:19', 'print'],
      ['held.run@21:2', '22:17', '22:28', 'held.setup@14:38', undefined, '15:38'],
      ['held', '23:2', '23:7', { local: 'held.run@21:2' }, undefined, '22:2'],
      ['held', '25:9', '25:23', 'print', undefined, '3:0'],
      ['shadow.setup@27:38', '32:11', '32:19', 'save'],
      ['shadow', '35:9', '35:23', 'shadow.setup@27:38', 'setup@33:27', '28:38'],
      ['competing.setup@37:38', '41:11', '41:19'],
      ['competing', '45:2', '45:14', 'competing.setup@37:38', 'setup@42:25', '38:38'],
      ['competing', '46:9', '46:22', 'competing.setup@37:38', 'setup@43:27', '38:38'],
      ['uncalled.setup@48:38', '52:11', '52:19'],
      ['uncalled', '55:9', '55:23', 'save', 'click@53:16', '2:0'],
      ['changed.setup@57:38', '61:11', '61:19', 'save'],
      ['changed', '64:2', '64:16', 'changed.setup@57:38', undefined, '58:38'],
      ['changed', '66:9', '66:23', 'print', undefined, '2:0'],
    ],
  );
});

test('checks saved setup calls before rebinding their original object', async () => {
  const source = (receiver: string) => `function first(){return 1}
function save(){return 2}
function print(){return 3}
function setup(){return 4}
export function retained(){
  /** @this {{click:typeof first}} */ function setup(${receiver}){const button=this;button.click=save;button.click=print}
  let button={click:first,setup};
  const saved=button;
  function run(){saved.setup()}
  run();
  button={click:saved.click,setup};
  return button
}
export function explicit(){
  /** @this {{click:typeof first}} */ function change(${receiver}){this.click=save;this.click=print}
  let button={click:first,setup:change};
  const saved=button;
  function run(){saved.setup()}
  run();
  button={click:saved.click,setup:change};
  return button
}
export function changed(){
  /** @this {{click:typeof first}} */ function setup(${receiver}){this.click=save;this.click=print}
  let button={click:first,setup};
  const saved=button;
  function run(){saved.setup()}
  saved.setup=print;
  run();
  button={click:saved.click,setup};
  return button
}
export function maybe(flag=false){
  /** @this {{click:typeof first}} */ function setup(${receiver}){this.click=save;this.click=print}
  let button={click:first,setup};
  const saved=button;
  function run(){saved.setup()}
  if(flag)saved.setup=print;
  run();
  button={click:saved.click,setup};
  return button
}
export function later(){
  /** @this {{click:typeof first}} */ function setup(${receiver}){this.click=save;this.click=print}
  function run(){saved.setup()}
  let button={click:first,setup};
  const saved=button;
  run();
  saved.setup=print;
  button={click:saved.click,setup};
  return button
}
export function during(){
  /** @this {{click:typeof first}} */ function setup(${receiver}){const button=this;button.click=save;button.click=print}
  let button={click:first,setup};
  const saved=button;
  function run(unused=print){saved.setup()}
  run(saved.setup=print);
  button={click:saved.click,setup};
  return button
}`;
  // The signature stays on the original function. A replacement before
  // the call supplies print, while the conditional replacement proves
  // neither function. A later write leaves the setup call intact.
  await assertInitialCallbackCalls(
    { 'typed.ts': source('this:{click:typeof first}'), 'plain.js': source('') },
    [
      ['retained.run@8:2', '9:17', '9:30', 'retained.setup@5:38', undefined, '6:38'],
      ['retained', '10:2', '10:7', { local: 'retained.run@8:2' }, undefined, '9:2'],
      ['explicit.run@17:2', '18:17', '18:30', 'explicit.change@14:38', undefined, '15:38'],
      ['explicit', '19:2', '19:7', { local: 'explicit.run@17:2' }, undefined, '18:2'],
      ['changed.run@26:2', '27:17', '27:30', 'print', undefined, '24:38'],
      ['changed', '29:2', '29:7', { local: 'changed.run@26:2' }, undefined, '27:2'],
      ['maybe.run@36:2', '37:17', '37:30', undefined, undefined, '34:38'],
      ['maybe', '39:2', '39:7', { local: 'maybe.run@36:2' }, undefined, '37:2'],
      ['later.run@44:2', '45:17', '45:30', 'later.setup@43:38', undefined, '44:38'],
      ['later', '48:2', '48:7', { local: 'later.run@44:2' }, undefined, '45:2'],
      ['during.run@56:2', '57:29', '57:42', 'print', undefined, '54:38'],
      ['during', '58:2', '58:24', { local: 'during.run@56:2' }, undefined, '57:2'],
    ],
  );
});

test('orders direct calls and intervening writes between repeated helper invocations', async () => {
  const source = `function first(){return 1}
function save(){return 2}
function print(){return 3}
function decoy(){return 4}
export function sequence(){
  const button={click:first};
  function run(action=first){return button.click()}
  button.click();
  const result=run(button.click=save);
  button.click();
  run(button.click=print);
  return button.click()
}
export function scoped(){
  const button={click:first};
  function run(action=first){return button.click()}
  run(button.click=save);
  {
    const print=decoy;
    const value=run(button.click=print);
    return [value,button.click()]
  }
}
export function inactive(){
  const button={click:first};
  function run(action=first){return button.click()}
  function unused(){return run(button.click=decoy)}
  run(button.click=save);
  return run(button.click=print)
}
export function written(){
  const button={click:first,replace(){this.click=print}};
  function run(action=first){return button.click()}
  run(button.click=save);
  button.replace();
  return run()
}
export function separate(){
  const button={click:first};
  function run(action=first){return button.click()}
  function replace(){button.click=print}
  run(button.click=save);
  replace();
  return run()
}
export function optional(flag=false){
  const button={click:first};
  function run(action=first){return button.click()}
  run(button.click=save);
  if(flag)button.click=print;
  return run()
}
export function branches(flag=false){
  const button={click:first};
  function run(action=first){return button.click()}
  if(flag)run(button.click=save);
  else run(button.click=print);
  return run()
}
export function restore(){
  const button={click:first,replace(){this.click=decoy}};
  function run(action=first){return button.click()}
  run(button.click=save);
  button.replace();
  return run(button.click=print)
}
export function saved(){
  const button={click:first};
  function run(action=first){return button.click()}
  run(button.click=save);
  const action=button.click=print;
  return run(action)
}`;
  // Each direct use observes one value. The helper can observe several,
  // but a call in an unused function cannot change what the helper sees.
  // In optional, only the first invocation has a definite callback.
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['sequence.run@6:2', '7:36', '7:50', ['save', 'print']],
    ['sequence', '8:2', '8:16', 'first'],
    ['sequence', '9:15', '9:37', { local: 'sequence.run@6:2' }, undefined, '7:2'],
    ['sequence', '10:2', '10:16', 'save'],
    ['sequence', '11:2', '11:25', undefined, undefined, '7:2'],
    ['sequence', '12:9', '12:23', 'print'],
    ['scoped.run@15:2', '16:36', '16:50', ['save', 'decoy']],
    ['scoped', '17:2', '17:24', { local: 'scoped.run@15:2' }, undefined, '16:2'],
    ['scoped', '20:16', '20:39', undefined, undefined, '16:2'],
    ['scoped', '21:18', '21:32', 'decoy'],
    ['inactive.run@25:2', '26:36', '26:50', ['save', 'print']],
    ['inactive.unused@26:2', '27:27', '27:50', { local: 'inactive.run@25:2' }, undefined, '26:2'],
    ['inactive', '28:2', '28:24', { local: 'inactive.run@25:2' }, undefined, '26:2'],
    ['inactive', '29:9', '29:32', undefined, undefined, '26:2'],
    ['written.run@32:2', '33:36', '33:50', ['save', 'print']],
    ['written', '34:2', '34:24', { local: 'written.run@32:2' }, undefined, '33:2'],
    ['written', '35:2', '35:18', undefined, { method: 'replace@31:28#0' }, '32:28'],
    ['written', '36:9', '36:14', undefined, undefined, '33:2'],
    ['separate.run@39:2', '40:36', '40:50', ['save', 'print']],
    ['separate', '42:2', '42:24', { local: 'separate.run@39:2' }, undefined, '40:2'],
    ['separate', '43:2', '43:11', { local: 'separate.replace@40:2' }, undefined, '41:2'],
    ['separate', '44:9', '44:14', undefined, undefined, '40:2'],
    ['optional.run@47:2', '48:36', '48:50', 'save'],
    ['optional', '49:2', '49:24', { local: 'optional.run@47:2' }, undefined, '48:2'],
    ['optional', '51:9', '51:14', undefined, undefined, '48:2'],
    ['branches.run@54:2', '55:36', '55:50', ['save', 'print']],
    ['branches', '56:10', '56:32', { local: 'branches.run@54:2' }, undefined, '55:2'],
    ['branches', '57:7', '57:30', undefined, undefined, '55:2'],
    ['branches', '58:9', '58:14', undefined, undefined, '55:2'],
    ['restore.run@61:2', '62:36', '62:50', ['save', 'print']],
    ['restore', '63:2', '63:24', { local: 'restore.run@61:2' }, undefined, '62:2'],
    ['restore', '64:2', '64:18', undefined, { method: 'replace@60:28#0' }, '61:28'],
    ['restore', '65:9', '65:32', undefined, undefined, '62:2'],
    ['saved.run@68:2', '69:36', '69:50', ['save', 'print']],
    ['saved', '70:2', '70:24', { local: 'saved.run@68:2' }, undefined, '69:2'],
    ['saved', '72:9', '72:20', undefined, undefined, '69:2'],
  ]);
});

test('tracks the callbacks installed at each invocation of the same helper', async () => {
  const source = `function first(){return 1}
function save(){return 2}
function print(){return 3}
function local(){return 4}
export function both(){
  const button={click:first};
  function run(action=first){return button.click()}
  run(button.click=save);
  return run(button.click=print)
}
export function restored(){
  let button={click(){return 1}};
  function run(action=first){return button.click()}
  run(button.click=save);
  run(button.click=print);
  return run(button.click=save)
}
export function earlier(){
  const button={click:first};
  function run(action=first){return button.click()}
  button.click();
  run(button.click=save);
  return run(button.click=first)
}
export function shadow(){
  const button={click:first};
  function run(action=first){return button.click()}
  run(button.click=save);
  const print=local;
  {const local=first;return run(button.click=print)}
}
export function alternate(){
  const button={click:first};
  function run(action=first){return button.click()}
  run(button.click=save);
  function again(){return run(button.click=print)}
  return again()
}
export function guarded(flag=false){
  const button={click:first};
  function run(action=first){return button.click()}
  run(button.click=save);
  if (flag) return run((button.click=print));
  return run()
}
export function reset(){
  const button={click:first};
  function run(action=first){return button.click()}
  run(button.click=save);
  button.click=first;
  return run(/* again */button.click=print)
}
export function other(){
  const button={click:first};
  function run(action=first){return button.click()}
  run(button.click=save);
  {const button={click:first};return run(button.click=print)}
}
export function changed(){
  const button={click:first};
  function run(action=first){return button.click()}
  run(button.click=save);
  let print=local;
  print=save;
  return run(button.click=print)
}
export function unknown(flag=false){
  const button={click:first};
  function run(action=first){return button.click()}
  run(button.click=save);
  const uncertain=flag?print:local;
  return run(button.click=uncertain)
}`;
  // The signature belongs to the initializer. Each invocation of run
  // can install a different implementation at the same member call site.
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['both.run@6:2', '7:36', '7:50', ['save', 'print']],
    ['both', '8:2', '8:24', { local: 'both.run@6:2' }, undefined, '7:2'],
    ['both', '9:9', '9:32', undefined, undefined, '7:2'],
    ['restored.run@12:2', '13:36', '13:50', ['save', 'print'], undefined, '12:14'],
    ['restored', '14:2', '14:24', { local: 'restored.run@12:2' }, undefined, '13:2'],
    ['restored', '15:2', '15:25', undefined, undefined, '13:2'],
    ['restored', '16:9', '16:31', undefined, undefined, '13:2'],
    ['earlier.run@19:2', '20:36', '20:50', ['save', 'first']],
    ['earlier', '21:2', '21:16', 'first'],
    ['earlier', '22:2', '22:24', { local: 'earlier.run@19:2' }, undefined, '20:2'],
    ['earlier', '23:9', '23:32', undefined, undefined, '20:2'],
    ['shadow.run@26:2', '27:36', '27:50', ['save', 'local']],
    ['shadow', '28:2', '28:24', { local: 'shadow.run@26:2' }, undefined, '27:2'],
    ['shadow', '30:28', '30:51', undefined, undefined, '27:2'],
    ['alternate.run@33:2', '34:36', '34:50', ['save', 'print']],
    ['alternate', '35:2', '35:24', { local: 'alternate.run@33:2' }, undefined, '34:2'],
    ['alternate.again@35:2', '36:26', '36:49', { local: 'alternate.run@33:2' }, undefined, '34:2'],
    ['alternate', '37:9', '37:16', { local: 'alternate.again@35:2' }, undefined, '36:2'],
    ['guarded.run@40:2', '41:36', '41:50', ['save', 'print']],
    ['guarded', '42:2', '42:24', { local: 'guarded.run@40:2' }, undefined, '41:2'],
    ['guarded', '43:19', '43:44', undefined, undefined, '41:2'],
    ['guarded', '44:9', '44:14', undefined, undefined, '41:2'],
    ['reset.run@47:2', '48:36', '48:50', ['save', 'print']],
    ['reset', '49:2', '49:24', { local: 'reset.run@47:2' }, undefined, '48:2'],
    ['reset', '51:9', '51:43', undefined, undefined, '48:2'],
    ['other.run@54:2', '55:36', '55:50', 'save'],
    ['other', '56:2', '56:24', { local: 'other.run@54:2' }, undefined, '55:2'],
    ['other', '57:37', '57:60', undefined, undefined, '55:2'],
    ['changed.run@60:2', '61:36', '61:50', 'save'],
    ['changed', '62:2', '62:24', { local: 'changed.run@60:2' }, undefined, '61:2'],
    ['changed', '65:9', '65:32', undefined, undefined, '61:2'],
    ['unknown.run@68:2', '69:36', '69:50', 'save'],
    ['unknown', '70:2', '70:24', { local: 'unknown.run@68:2' }, undefined, '69:2'],
    ['unknown', '72:9', '72:36', undefined, undefined, '69:2'],
  ]);
});

test('orders a helper write by invocation when a method returns the same object', async () => {
  const source = `function first(){return 1}
function spare(){return 2}
function other(){return 3}
function wrong(){return 4}
export function once(){const b={go:first,reset(){return this}};function set(){b.go=other}set();return b.reset().go()}
export function stored(){const b={go:first,reset(){return this}};function set(){b.go=other}set();const c=b.reset();return c.go()}
export function late(){const b={go:first,reset(){return this}};function set(){b.go=other}set();return b.reset().go();b.go=wrong}
export function hoist(){const b={go:first,reset(){return this}};set();return b.reset().go();function set(){b.go=other}}
export function after(){const b={go:first,reset(){return this}};function set(){b.go=other}const v=b.reset().go();set();return v}
export function unused(){const b={go:first,reset(){return this}};function set(){b.go=other}return b.reset().go()}
export function direct(){const b={go:first,reset(){return this}};function set(){b.go=other}set();b.go=spare;return b.reset().go()}
export function prior(){const b={go:first,reset(){return this}};function set(){b.go=other}b.go=spare;set();return b.reset().go()}
export function twice(){const b={go:first,reset(){return this}};function set(){b.go=other}function put(){b.go=spare}set();put();return b.reset().go()}
export function shadow(){const b={go:first,reset(){return this}};function set(){const other=wrong;b.go=other}set();return b.reset().go()}
export function unknown(flag=false){const b={go:first,reset(){return this}};function set(){b.go=other}set();if(flag)b.go=spare;return b.reset().go()}
export function possible(flag=false){const b={go:first,reset(){return this}};function set(){b.go=other}if(flag)set();return b.reset().go()}`;
  // The compiler keeps the signature of first. The callable stored on
  // the object follows execution order, including a hoisted helper.
  await assertInitialCallbackCalls({ 'helpers.ts': source, 'plain.js': source }, [
    ['once', '5:89', '5:94', { local: 'once.set@4:63' }, undefined, '5:63'],
    ['once', '5:102', '5:116', 'other', 'go@4:32'],
    ['once', '5:102', '5:111', undefined, { method: 'reset@4:41#0' }, '5:41'],
    ['stored', '6:91', '6:96', { local: 'stored.set@5:65' }, undefined, '6:65'],
    ['stored', '6:105', '6:114', undefined, { method: 'reset@5:43#0' }, '6:43'],
    ['stored', '6:122', '6:128', 'other', 'go@5:34'],
    ['late', '7:89', '7:94', { local: 'late.set@6:63' }, undefined, '7:63'],
    ['late', '7:102', '7:116', 'other', 'go@6:32'],
    ['late', '7:102', '7:111', undefined, { method: 'reset@6:41#0' }, '7:41'],
    ['hoist', '8:64', '8:69', { local: 'hoist.set@7:92' }, undefined, '8:92'],
    ['hoist', '8:77', '8:91', 'other', 'go@7:33'],
    ['hoist', '8:77', '8:86', undefined, { method: 'reset@7:42#0' }, '8:42'],
    ['after', '9:98', '9:112', 'first', 'go@8:33'],
    ['after', '9:98', '9:107', undefined, { method: 'reset@8:42#0' }, '9:42'],
    ['after', '9:113', '9:118', { local: 'after.set@8:64' }, undefined, '9:64'],
    // The helper never runs. The property and its initializer both survive.
    ['unused', '10:98', '10:112', 'first', 'go@9:34'],
    ['unused', '10:98', '10:107', undefined, { method: 'reset@9:43#0' }, '10:43'],
    ['direct', '11:91', '11:96', { local: 'direct.set@10:65' }, undefined, '11:65'],
    ['direct', '11:115', '11:129', 'spare', 'go@10:34'],
    ['direct', '11:115', '11:124', undefined, { method: 'reset@10:43#0' }, '11:43'],
    ['prior', '12:101', '12:106', { local: 'prior.set@11:64' }, undefined, '12:64'],
    ['prior', '12:114', '12:128', 'other', 'go@11:33'],
    ['prior', '12:114', '12:123', undefined, { method: 'reset@11:42#0' }, '12:42'],
    ['twice', '13:116', '13:121', { local: 'twice.set@12:64' }, undefined, '13:64'],
    ['twice', '13:122', '13:127', { local: 'twice.put@12:90' }, undefined, '13:90'],
    ['twice', '13:135', '13:149', 'spare', 'go@12:33'],
    ['twice', '13:135', '13:144', undefined, { method: 'reset@12:42#0' }, '13:42'],
    ['shadow', '14:109', '14:114', { local: 'shadow.set@13:65' }, undefined, '14:65'],
    ['shadow', '14:122', '14:136'],
    ['shadow', '14:122', '14:131', undefined, { method: 'reset@13:43#0' }, '14:43'],
    ['unknown', '15:102', '15:107', { local: 'unknown.set@14:76' }, undefined, '15:76'],
    ['unknown', '15:134', '15:148'],
    ['unknown', '15:134', '15:143', undefined, { method: 'reset@14:54#0' }, '15:54'],
    ['possible', '16:111', '16:116', { local: 'possible.set@15:77' }, undefined, '16:77'],
    ['possible', '16:124', '16:138'],
    ['possible', '16:124', '16:133', undefined, { method: 'reset@15:55#0' }, '16:55'],
  ]);
});

test('matches the final own field after a spread on a returned object', async (t) => {
  const source = `function first(){return 1}
function spare(){return 2}
function other(){return 3}
function wrong(){return 4}
export function only(){const b={go:first,reset(){return {...this,go:other}}};return b.reset().go()}
export function saved(){const b={go:first,reset(){return {...this,go:other}}};const c=b.reset();return c.go()}
export function edit(){const b={go:first,reset(){return {...this,go:other}}};b.go=spare;return b.reset().go()}
export function diff(){const b={get val(){return 1},go:first,reset(){return {...this,go:other}}};return b.reset().go()}
export function shadow(){const b={go:first,reset(){return {...this,go:other}}};{const other=wrong;return b.reset().go()}}
export function suffix(){const b={go:first,reset(){return {...this,go:other,side:spare}}};return b.reset().go()}
export function object(){const b={go:first,reset(){return {...this,go:other}}};{const alt={go:wrong};return b.reset().go()}}
export function outer(){const b={go:first,reset(){return {...this,go:other}}};{const b={go:spare,reset(){return this}};return b.reset().go()}}`;
  const files = { 'spread.ts': source, 'plain.js': source };
  await assertReturnedProject(t, files, 32, 16);
  await assertInitialCallbackCalls(files, [
    ['only', '5:84', '5:98', 'other', 'reset@4:41.go@4:65', '3:0'],
    ['only', '5:84', '5:93', undefined, { method: 'reset@4:41#0' }, '5:41'],
    ['saved', '6:86', '6:95', undefined, { method: 'reset@5:42#0' }, '6:42'],
    ['saved', '6:103', '6:109', 'other', 'reset@5:42.go@5:66', '3:0'],
    ['edit', '7:95', '7:109', 'other', 'reset@6:41.go@6:65', '3:0'],
    ['edit', '7:95', '7:104', undefined, { method: 'reset@6:41#0' }, '7:41'],
    ['diff', '8:104', '8:118', 'other', 'reset@7:61.go@7:85', '3:0'],
    ['diff', '8:104', '8:113', undefined, { method: 'reset@7:61#0' }, '8:61'],
    ['shadow', '9:105', '9:119', 'other', 'reset@8:43.go@8:67', '3:0'],
    ['shadow', '9:105', '9:114', undefined, { method: 'reset@8:43#0' }, '9:43'],
    ['suffix', '10:97', '10:111', 'other', 'reset@9:43.go@9:67', '3:0'],
    ['suffix', '10:97', '10:106', undefined, { method: 'reset@9:43#0' }, '10:43'],
    ['object', '11:108', '11:122', 'other', 'reset@10:43.go@10:67', '3:0'],
    ['object', '11:108', '11:117', undefined, { method: 'reset@10:43#0' }, '11:43'],
    ['outer', '12:126', '12:140', 'spare', 'go@11:88', '2:0'],
    ['outer', '12:126', '12:135', undefined, { method: 'reset@11:97#0' }, '12:97'],
  ]);
});

test('uses the declaration on the returned receiver even inside a shadowing block', async (t) => {
  const source = `function first(){return 1}
function other(){return 2}
function wrong(){return 3}
export function direct(){const b={go:first,reset(){return this}};return b.reset().go()}
export function scoped(){const b={go:first,reset(){return this}};{const first=wrong;return b.reset().go()}}
export function nested(){const b={go:other,reset(){return {...this, go:first}}};{const b={go:first,reset(){return this}};return b.reset().go()}}
export function saved(){const b={go:first,reset(){return this}};const c=b.reset();return c.go()}
export function later(){const b={go:first,reset(){return this}};const v=b.reset().go();b.go=other;return v}
export function side(){const b={go:first,alt:other,reset(){this.alt=other;return this}};return b.reset().go()}
export function another(){const b={go:first};const x={go:other,reset(){return b}};return x.reset().go()}`;
  const files = { 'receiver.ts': source, 'plain.js': source };
  await assertReturnedProject(t, files, 28, 14);
  await assertInitialCallbackCalls(files, [
    ['direct', '4:72', '4:86', 'first', 'go@3:34'],
    ['direct', '4:72', '4:81', undefined, { method: 'reset@3:43#0' }, '4:43'],
    ['scoped', '5:91', '5:105', 'first', 'go@4:34'],
    ['scoped', '5:91', '5:100', undefined, { method: 'reset@4:43#0' }, '5:43'],
    ['nested', '6:128', '6:142', 'first', 'go@5:90'],
    ['nested', '6:128', '6:137', undefined, { method: 'reset@5:99#0' }, '6:99'],
    ['saved', '7:72', '7:81', undefined, { method: 'reset@6:42#0' }, '7:42'],
    ['saved', '7:89', '7:95', 'first', 'go@6:33'],
    ['later', '8:72', '8:86', 'first', 'go@7:33'],
    ['later', '8:72', '8:81', undefined, { method: 'reset@7:42#0' }, '8:42'],
    ['side', '9:95', '9:109', 'first', 'go@8:32'],
    ['side', '9:95', '9:104', undefined, { method: 'reset@8:51#0' }, '9:51'],
    ['another', '10:89', '10:103', 'first', 'go@9:35'],
    ['another', '10:89', '10:98', undefined, { method: 'reset@9:63#0' }, '10:63'],
  ]);
});

test('withholds callbacks replaced by later spreads or uncertain stores', async () => {
  const source = `function first(){return 1}
function spare(){return 2}
function other(){return 3}
function wrong(){return 4}
export function nestedChange(){let fn=first;const b={get val(){fn=spare;return 1},go:first,reset(){return {...this,go:fn}}};return b.reset().go()}
export function after(flag=false){const patch=flag?{go:first}:{};const b={go:first,reset(){return {...this,go:other,...patch}}};return b.reset().go()}
export function computed(key='go'){const b={go:first,reset(){return {...this,go:other,[key]:spare}}};return b.reset().go()}
export function changed(){const b={go:first,reset(){return {...this,go:other}}};{b.reset=()=>({...b,go:spare});return b.reset().go()}}
export function callFirst(){const b={go:first,reset(){return {...this,go:other}}};{const tmp=(b.reset=()=>({...b,go:wrong}));return b.reset().go()}}
export function behind(){const b={go:first,reset(){return {...this,go:other}}};{b.reset=()=>({...b,go:spare});const other=first;return b.reset().go()}}
export function held(flag=false){const alt={go:spare};const b={go:first,reset(){return flag?this:alt}};{const decoy=wrong;return b.reset().go()}}`;
  // Signatures can outlive an implementation. No initializer proves a
  // single value after a getter effect, an unknown key or a replacement.
  await assertInitialCallbackCalls({ 'effects.ts': source, 'plain.js': source }, [
    ['nestedChange', '5:131', '5:145'],
    ['nestedChange', '5:131', '5:140', undefined, { method: 'reset@4:91#0' }, '5:91'],
    ['after', '6:135', '6:149'],
    ['after', '6:135', '6:144', undefined, { method: 'reset@5:83#0' }, '6:83'],
    ['computed', '7:108', '7:122', undefined, undefined, '3:0'],
    ['computed', '7:108', '7:117', undefined, { method: 'reset@6:53#0' }, '7:53'],
    ['changed', '8:118', '8:132', undefined, undefined, '3:0'],
    ['changed', '8:118', '8:127', undefined, undefined, '8:44'],
    ['callFirst', '9:132', '9:146', undefined, undefined, '3:0'],
    ['callFirst', '9:132', '9:141', undefined, undefined, '9:46'],
    ['behind', '10:135', '10:149', undefined, undefined, '3:0'],
    ['behind', '10:135', '10:144', undefined, undefined, '10:43'],
    ['held', '11:129', '11:143', undefined, undefined, '2:0'],
    ['held', '11:129', '11:138', undefined, { method: 'reset@10:72#0' }, '11:72'],
  ]);
});

test('keeps the last write to one field when a method returns its receiver', async () => {
  const source = `function first(){return 1}
function spare(){return 2}
function other(){return 3}
function wrong(){return 4}
export function simple(){const b={go:first,reset(){this.go=spare;this.go=other;return this}};return b.reset().go()}
export function thrice(){const b={go:first,reset(){this.go=spare;this.go=first;this.go=other;return this}};return b.reset().go()}
export function saved(){const b={go:first,reset(){this.go=spare;this.go=other;return this}};const c=b.reset();return c.go()}
export function later(){const b={go:first,reset(){this.go=spare;this.go=other;return this}};b.reset();return b.go()}
export function guarded(flag=false){const b={go:first,reset(){this.go=spare;if(flag)this.go=other;return this}};return b.reset().go()}
export function comments(){const b={go:first,reset(){this.go=spare; /* applied */ this.go=other;return this}};return b.reset().go()}
export function shadow(){const b={go:first,reset(){this.go=spare;this.go=other;return this}};{const other=wrong;return b.reset().go()}}
export function separate(flag=false){const b={go:first,reset(){this.go=spare;this.go=other;return this}};if(flag)b.reset();return b.go()}`;
  // The declared signature is still first. An unconditional reset replaces
  // that value twice. A guarded store or call leaves multiple live paths.
  await assertInitialCallbackCalls({ 'writes.ts': source, 'plain.js': source }, [
    ['simple', '5:100', '5:114', 'other', 'go@4:34'],
    ['simple', '5:100', '5:109', undefined, { method: 'reset@4:43#0' }, '5:43'],
    ['thrice', '6:114', '6:128', 'other', 'go@5:34'],
    ['thrice', '6:114', '6:123', undefined, { method: 'reset@5:43#0' }, '6:43'],
    ['saved', '7:100', '7:109', undefined, { method: 'reset@6:42#0' }, '7:42'],
    ['saved', '7:117', '7:123', 'other', 'go@6:33'],
    ['later', '8:92', '8:101', undefined, { method: 'reset@7:42#0' }, '8:42'],
    ['later', '8:109', '8:115', 'other'],
    ['guarded', '9:119', '9:133'],
    ['guarded', '9:119', '9:128', undefined, { method: 'reset@8:54#0' }, '9:54'],
    ['comments', '10:117', '10:131', 'other', 'go@9:36'],
    ['comments', '10:117', '10:126', undefined, { method: 'reset@9:45#0' }, '10:45'],
    ['shadow', '11:119', '11:133', 'other', 'go@10:34'],
    ['shadow', '11:119', '11:128', undefined, { method: 'reset@10:43#0' }, '11:43'],
    ['separate', '12:113', '12:122', undefined, { method: 'reset@11:55#0' }, '12:55'],
    ['separate', '12:130', '12:136'],
  ]);
});

test('preserves a private factory name and distinguishes a captured alias from a parameter', async () => {
  const source = `function save(){return 1}
function open(){return 2}
export function same(){const button={setup:function open(){return {click:open}}};return button.setup().click()}
export function privateName(){const button={setup:function other(){return {read:other}}};return button.setup().read()}
export function parameter(){const button={setup(id=1){return {log:save}}};return button.setup(2).log()}
export function newValue(){const fn=save;const button={setup(save=1){return {pick:fn}}};return button.setup(3).pick()}
export function alias(){const fn=save;const button={setup:function fn(){return {click:fn}}};return button.setup().click()}
export function reassigned(){let fn=open;const button={setup:function fn(){return {click:fn}}};fn=save;return button.setup().click()}
export function valid(){const fn=save;const button={setup:function pick(){return {click:fn}}};return button.setup().click()}`;
  await assertInitialCallbackCalls({ 'named.ts': source, 'plain.js': source }, [
    ['same', '3:88', '3:110', 'same.setup@2:37', 'setup@2:43.click@2:67', '3:43'],
    ['same', '3:88', '3:102', 'same.setup@2:37', undefined, '3:43'],
    ['privateName', '4:96', '4:117', 'privateName.setup@3:44', 'setup@3:50.read@3:75', '4:50'],
    ['privateName', '4:96', '4:110', 'privateName.setup@3:44', undefined, '4:50'],
    ['parameter', '5:81', '5:102', 'save', 'setup@4:42.log@4:62'],
    ['parameter', '5:81', '5:96', undefined, { method: 'setup@4:42#1' }, '5:42'],
    ['newValue', '6:95', '6:117', 'save', 'setup@5:55.pick@5:77'],
    ['newValue', '6:95', '6:110', undefined, { method: 'setup@5:55#1' }, '6:55'],
    ['alias', '7:99', '7:121', 'alias.setup@6:52', 'setup@6:58.click@6:80', '7:58'],
    ['alias', '7:99', '7:113', 'alias.setup@6:52', undefined, '7:58'],
    ['reassigned', '8:110', '8:132', 'reassigned.setup@7:55', 'setup@7:61.click@7:83', '8:61'],
    ['reassigned', '8:110', '8:124', 'reassigned.setup@7:55', undefined, '8:61'],
    ['valid', '9:101', '9:123', 'save', 'setup@8:58.click@8:82'],
    ['valid', '9:101', '9:115', 'valid.setup@8:52', undefined, '9:58'],
  ]);
});

async function assertReturnedProject(
  t: TestContext,
  files: Record<string, string>,
  calls: number,
  properties: number,
) {
  const root = await mkdtemp(join(tmpdir(), 'gitnexus-result-fields-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const compilerOptions = {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    strict: true,
    target: 'ESNext',
    module: 'Preserve',
    types: [],
  };
  writeFixtureRepo(root, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, calls);
  assert.equal(counts.CALLABLE_PROPERTIES, properties);
}

test('preserves both calls and their property declarations on returned objects', async (t) => {
  const source = `function save(){return 2}
export function withInput(){const button={setup(arg=1){return {launch:save}}};return button.setup(2).launch()}
export function local(){const button={setup(){const menu={press:save};return menu}};return button.setup().press()}
export function func(){const button={setup:function(){return {work:save}}};return button.setup().work()}
export function distinct(){function setup(){return {reload:save}}const button={setup};return button.setup().reload()}
export async function asyncCall(){const button={async setup(){return {store:save}}};return (await button.setup()).store()}`;
  const files = { 'owners.ts': source, 'plain.js': source };
  await assertReturnedProject(t, files, 20, 14);
  await assertInitialCallbackCalls(files, [
    ['withInput', '2:85', '2:109', 'save', 'setup@1:42.launch@1:63'],
    ['withInput', '2:85', '2:100', undefined, { method: 'setup@1:42#1' }, '2:42'],
    ['local', '3:91', '3:113', 'save', 'setup@2:38.press@2:58'],
    ['local', '3:91', '3:105', undefined, { method: 'setup@2:38#0' }, '3:38'],
    ['func', '4:82', '4:103', 'save', 'setup@3:43.work@3:62'],
    ['func', '4:82', '4:96', 'func.setup@3:37', undefined, '4:43'],
    ['distinct', '5:93', '5:116', 'save', 'setup@4:27.reload@4:52'],
    ['distinct', '5:93', '5:107', 'distinct.setup@4:27', 'setup@4:79', '5:27'],
    ['asyncCall', '6:91', '6:121', 'save', 'setup@5:48.store@5:70'],
    ['asyncCall', '6:98', '6:112', undefined, { method: 'setup@5:48#0' }, '6:48'],
  ]);
});

test('reads a returned callback from the factory scope under caller shadowing', async () => {
  const source = `function save(){return 1}
function open(){return 2}
export function local(){const button={setup(){return {click:save}}};{function save(){return 3}return button.setup().click()}}
export function alias(){const run=save;const button={setup(){return {click:run}}};{function run(){return 3}return button.setup().click()}}
export function binding(){const fn=save;const button={setup(){return {click:fn}}};return button.setup().click()}`;
  await assertInitialCallbackCalls({ 'owners.ts': source, 'plain.js': source }, [
    ['local', '3:101', '3:123', 'save', 'setup@2:38.click@2:54'],
    ['local', '3:101', '3:115', undefined, { method: 'setup@2:38#0' }, '3:38'],
    ['alias', '4:114', '4:136', 'save', 'setup@3:53.click@3:69'],
    ['alias', '4:114', '4:128', undefined, { method: 'setup@3:53#0' }, '4:53'],
    ['binding', '5:89', '5:111', 'save', 'setup@4:54.click@4:70'],
    ['binding', '5:89', '5:103', undefined, { method: 'setup@4:54#0' }, '5:54'],
  ]);
});

test('does not claim an async result before thenable assimilation', async () => {
  const source = `function save(){return 2}
function other(){return 3}
export async function custom(){
 const button={async setup(){return {read:save,then(resolve:(value:{read:typeof other})=>void){resolve({read:other})}}}}
 return (await button.setup()).read()
}
export async function basic(){const button={async setup(){return {read:save}}};return (await button.setup()).read()}`;
  // The declared callback of the value passed to resolve is distinct
  // from the field of the thenable. Do not call its same-named field.
  await assertInitialCallbackCalls({ 'calls.ts': source }, [
    ['custom', '5:8', '5:37', undefined, undefined, '2:0'],
    ['custom', '5:15', '5:29', undefined, { method: 'setup@3:15#0' }, '4:15'],
    ['basic', '7:86', '7:115', 'save', 'setup@6:44.read@6:66'],
    ['basic', '7:93', '7:107', undefined, { method: 'setup@6:44#0' }, '7:44'],
  ]);
});

test('reads callbacks of newly returned objects when setup runs', async () => {
  const source = `function open(){return 1}
function save(){return 2}
export function rebinding(){let fn=open;const button={setup(){return {click:fn}}};fn=save;return button.setup().click()}
export function closed(){let fn=open;const button={setup:()=>({click:fn})};fn=save;const saved=button.setup();return saved.click()}
export function guarded(flag=true){let fn=open;const button={setup(){return {click:fn}}};if(flag)fn=save;return button.setup().click()}
export function stable(){let fn=open;const button={setup(){return {click:fn}}};const result=button.setup().click();fn=save;return result}`;
  await assertInitialCallbackCalls({ 'timing.ts': source, 'saved-timing.js': source }, [
    ['rebinding', '3:97', '3:119', 'save', 'setup@2:54.click@2:70'],
    ['rebinding', '3:97', '3:111', undefined, { method: 'setup@2:54#0' }, '3:54'],
    ['closed', '4:95', '4:109', 'closed.setup@3:51', undefined, '4:57'],
    ['closed', '4:117', '4:130', 'save', 'setup@3:57.click@3:63'],
    ['guarded', '5:112', '5:134'],
    ['guarded', '5:112', '5:126', undefined, { method: 'setup@4:61#0' }, '5:61'],
    ['stable', '6:92', '6:114', 'open', 'setup@5:51.click@5:67'],
    ['stable', '6:92', '6:106', undefined, { method: 'setup@5:51#0' }, '6:51'],
  ]);
});

test('selects the written callback only on paths reaching the returned member', async () => {
  const source = `function open(){return 1}
function save(){return 2}
function other(){return 3}
export function guarded(flag=true){const button={setup(){return this},click:open};if(flag){button.click=save;return button.setup().click()}return 0}
export function left(flag=true){const button={setup(){return this},click:open};if(flag)button.click=save; if(flag)return button.setup().click();return 0}
export function right(flag=true){const button={setup(){return this},click:open};if(flag)button.click=save; if(flag)return 0;return button.setup().click()}`;
  await assertInitialCallbackCalls({ 'guard.ts': source, 'paths.js': source }, [
    ['guarded', '4:116', '4:138', 'save', 'click@3:70'],
    ['guarded', '4:116', '4:130', undefined, { method: 'setup@3:49#0' }, '4:49'],
    ['left', '5:121', '5:143', 'save', 'click@4:67'],
    ['left', '5:121', '5:135', undefined, { method: 'setup@4:46#0' }, '5:46'],
    ['right', '6:131', '6:153', 'open', 'click@5:68'],
    ['right', '6:131', '6:145', undefined, { method: 'setup@5:47#0' }, '6:47'],
  ]);
});

test('checks the returned member independently of the method producing it', async () => {
  const source = `function open(){return 1}
function save(){return 2}
function other(){return 3}
function click(){return 4}
export function changed(){const button={setup(){return this},click(){return 1}};button.click=save;return button.setup().click()}
export function changedSaved(){const button={setup(){return this},click(){return 1}};button.click=save;const result=button.setup();return result.click()}
export function alias(){const button={setup(){return this},click(){return 1}};const other=button;other.click=save;return button.setup().click()}
export function current(){const button={setup(){return this},click:open};button.click=save;return button.setup().click()}
export function blocked(flag=false){const button={setup(){return this},click(){return 1}};if(flag)button.click=save;return button.setup().click()}
export function after(){const button={setup(){return this},click(){return 1}};const result=button.setup().click();button.click=save;return result}
export function storeElse(){const button={setup(){this.reset=other;return this},reset:open,click(){return 1}};button.click=save;return button.setup().click()}
export function guarded(flag = true){const button={setup(){this.reset=other;return this},reset:open,click(){return 1}};if(flag)button.click=save;return button.setup().click()}`;
  // The compiler keeps click's signature. Its value changes at a direct
  // store but stays uncertain if only one path performs that store.
  await assertInitialCallbackCalls({ 'edits.ts': source, 'plain.js': source }, [
    ['changed', '5:105', '5:127', 'save', undefined, '5:61'],
    ['changed', '5:105', '5:119', undefined, { method: 'setup@4:40#0' }, '5:40'],
    ['changedSaved', '6:116', '6:130', undefined, { method: 'setup@5:45#0' }, '6:45'],
    ['changedSaved', '6:138', '6:152', 'save', undefined, '6:66'],
    ['alias', '7:121', '7:143', 'save', undefined, '7:59'],
    ['alias', '7:121', '7:135', undefined, { method: 'setup@6:38#0' }, '7:38'],
    ['current', '8:98', '8:120', 'save', 'click@7:61'],
    ['current', '8:98', '8:112', undefined, { method: 'setup@7:40#0' }, '8:40'],
    ['blocked', '9:123', '9:145', undefined, undefined, '9:71'],
    ['blocked', '9:123', '9:137', undefined, { method: 'setup@8:50#0' }, '9:50'],
    ['after', '10:91', '10:113', undefined, { method: 'click@9:59#0' }, '10:59'],
    ['after', '10:91', '10:105', undefined, { method: 'setup@9:38#0' }, '10:38'],
    ['storeElse', '11:135', '11:157', 'save', undefined, '11:91'],
    ['storeElse', '11:135', '11:149', undefined, { method: 'setup@10:42#0' }, '11:42'],
    ['guarded', '12:152', '12:174', undefined, undefined, '12:100'],
    ['guarded', '12:152', '12:166', undefined, { method: 'setup@11:51#0' }, '12:51'],
  ]);
});

test('keeps the actual receiver when methods are copied or return a new object', async () => {
  const source = `function open(){return 1}
function save(){return 2}
function other(){return 3}
export function copied(){const base={setup(){return this},click(){return 1}};const button={...base,click:save};return button.setup().click()}
export function held(){const base={setup(){return this},click(){return 1}};const button={...base,click:save};const saved=button.setup();return saved.click()}
export function basic(){const base={setup(){return this},click(){return 1}};const button={...base};return button.setup().click()}
export function returned(){const button={setup(){return {launch:open}}};return button.setup().launch()}
export function returnedSaved(){const button={setup(){return {draw:save}}};const saved=button.setup();return saved.draw()}
export function gets(){const menu={paint:save};const button={get setup(){return ()=>menu}};return button.setup().paint()}
export function allocated(){const menu={check2:open};const button={setup(){return menu}};const unrelated=other;return button.setup().check2()}
export function arrow(){const button={setup:()=>({push:other})};return button.setup().push()}
export function getter(){const menu={item:open};const outer={get setup(){return ()=>menu}};const saved=outer.setup();return saved.item()}
export function alias(){const button={enter:open,setup(){return this}};button.setup=()=>button;return button.setup().enter()}
export function opaque(handler = () => ({paint:open})){const menu={paint:open};const button={get setup(){return handler}};return button.setup().paint()}
export function replace(flag = true){const menu={enter:save,setup(){return this}};const button={enter:open,setup(){return this}};button.setup=()=>flag?menu:button;return button.setup().enter()}`;
  // The call signature can still name the method on the original object.
  // A copied method reads this.click on the object it was called on.
  await assertInitialCallbackCalls({ 'controls.ts': source, 'plain.js': source }, [
    ['copied', '4:118', '4:140', 'save', 'click@3:99', '4:58'],
    ['copied', '4:118', '4:132', undefined, { method: 'setup@3:37#0' }, '4:37'],
    ['held', '5:121', '5:135', undefined, { method: 'setup@4:35#0' }, '5:35'],
    ['held', '5:143', '5:156', 'save', 'click@4:97', '5:56'],
    ['basic', '6:106', '6:128', undefined, { method: 'click@5:57#0' }, '6:57'],
    ['basic', '6:106', '6:120', undefined, { method: 'setup@5:36#0' }, '6:36'],
    ['returned', '7:79', '7:102', 'open', 'setup@6:41.launch@6:57'],
    ['returned', '7:79', '7:93', undefined, { method: 'setup@6:41#0' }, '7:41'],
    ['returnedSaved', '8:87', '8:101', undefined, { method: 'setup@7:46#0' }, '8:46'],
    ['returnedSaved', '8:109', '8:121', 'save', 'setup@7:46.draw@7:62', '2:0'],
    ['gets', '9:98', '9:120', 'save', 'paint@8:35', '2:0'],
    ['gets', '9:98', '9:112', undefined, undefined, '9:80'],
    ['allocated', '10:118', '10:141', 'open', 'check2@9:40'],
    ['allocated', '10:118', '10:132', undefined, { method: 'setup@9:67#0' }, '10:67'],
    ['arrow', '11:71', '11:92', 'other', 'setup@10:44.push@10:50', '3:0'],
    ['arrow', '11:71', '11:85', 'arrow.setup@10:38', undefined, '11:44'],
    ['getter', '12:103', '12:116', undefined, undefined, '12:80'],
    ['getter', '12:124', '12:136', 'open', 'item@11:37'],
    ['alias', '13:102', '13:124', 'open', 'enter@12:38'],
    ['alias', '13:102', '13:116', undefined, undefined, '13:49'],
    ['opaque', '14:129', '14:151'],
    ['opaque', '14:129', '14:143', undefined, undefined, '14:33'],
    ['replace', '15:170', '15:192'],
    ['replace', '15:170', '15:184', undefined, undefined, '15:107'],
  ]);
});

test('follows the object returned by a replacement setup method', async () => {
  const source = `function save(){return 1}
function print(){return 2}
function wrong(){return 3}
function click(){return 4}
export function replace(){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>menu;
  return button.setup().click()
}
export function reused(flag=false){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return flag?menu:this}};
  button.setup=()=>{return menu};
  return button.setup().click()
}
export function conditional(flag=false){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>flag?menu:button;
  return button.setup().click()
}
export function overwritten(flag=false){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>menu;
  if(flag)menu.click=wrong;
  return button.setup().click()
}
export function changed(flag=false){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return menu},label:(menu.click=flag?wrong:save)};
  button.setup=()=>menu;
  return button.setup().click()
}
export function getter(flag=false){
  const menu={get click(){return flag?print:save},setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>menu;
  return button.setup().click()
}`;
  // The checker keeps the original setup signature. The call no longer
  // runs that method. Only a definite replacement identifies the result.
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['replace', '9:9', '9:31', 'print', 'click@5:14'],
    ['replace', '9:9', '9:23', undefined, undefined, '7:27'],
    ['reused', '15:9', '15:31', 'print', 'click@11:14'],
    ['reused', '15:9', '15:23', undefined, undefined, '13:27'],
    ['conditional', '21:9', '21:31'],
    ['conditional', '21:9', '21:23', undefined, undefined, '19:27'],
    ['overwritten', '28:9', '28:31'],
    ['overwritten', '28:9', '28:23', undefined, undefined, '25:27'],
    ['changed', '34:9', '34:31', undefined, undefined, '2:0'],
    ['changed', '34:9', '34:23', undefined, undefined, '32:27'],
    ['getter', '40:9', '40:31'],
    ['getter', '40:9', '40:23', undefined, undefined, '38:27'],
  ]);
});

test('reads the returned object in the factory scope across writes and shadows', async () => {
  const source = `function save(){return 1}
function print(){return 2}
function wrong(){return 3}
function click(){return 4}
export function written(){
  const menu={click:print};
  const button={click:save,setup(){return menu}};
  button.click=wrong;
  return button.setup().click()
}
export function alias(){
  const menu={click:print};
  const button={click:save,setup(){return menu}};
  const old=button;
  old.click=wrong;
  return button.setup().click()
}
export function guarded(flag=false){
  const menu={click:print};
  const button={click:save,setup(){return menu}};
  if(flag)button.click=wrong;
  return button.setup().click()
}
export function nested(){
  const menu={click:print};
  const button={click:save,setup(){return menu}};
  {const print=wrong;return button.setup().click()}
}
export function hidden(){
  const menu={click:print};
  const button={click:save,setup(){return menu}};
  {const menu={click:wrong};return button.setup().click()}
}
export function store(flag=false){
  const menu={click:print};
  const button={click:save,setup(){return menu}};
  if(flag)menu.click=wrong;
  return button.setup().click()
}`;
  // A store on button does not change menu. A shadow at the call site
  // cannot select a different menu or change the callback captured there.
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['written', '9:9', '9:31', 'print', 'click@5:14', '2:0'],
    ['written', '9:9', '9:23', undefined, { method: 'setup@6:27#0' }, '7:27'],
    ['alias', '16:9', '16:31', 'print', 'click@11:14', '2:0'],
    ['alias', '16:9', '16:23', undefined, { method: 'setup@12:27#0' }, '13:27'],
    ['guarded', '22:9', '22:31', 'print', 'click@18:14', '2:0'],
    ['guarded', '22:9', '22:23', undefined, { method: 'setup@19:27#0' }, '20:27'],
    ['nested', '27:28', '27:50', 'print', 'click@24:14', '2:0'],
    ['nested', '27:28', '27:42', undefined, { method: 'setup@25:27#0' }, '26:27'],
    ['hidden', '32:35', '32:57', 'print', 'click@29:14', '2:0'],
    ['hidden', '32:35', '32:49', undefined, { method: 'setup@30:27#0' }, '31:27'],
    ['store', '38:9', '38:31', undefined, undefined, '2:0'],
    ['store', '38:9', '38:23', undefined, { method: 'setup@35:27#0' }, '36:27'],
  ]);
});

test('keeps the common returned callback without choosing a property owner', async () => {
  const source = `function save(){return 1}
function print(){return 2}
function click(){return 3}
function wrong(){return 4}
export function same(flag=false){
  const menu={click:print};
  const button={click:save,setup(){return flag?menu:this}};
  button.click=print;
  return button.setup().click()
}
export function alias(flag=false){
  const menu={click:print};
  const button={click:save,setup(){return flag?this:menu}};
  const old=button;
  old.click=print;
  return button.setup().click()
}
export function different(flag=false){
  const menu={click:print};
  const button={click:save,setup(){return flag?menu:this}};
  button.click=wrong;
  return button.setup().click()
}
export function conditional(flag=false,edit=false){
  const menu={click:print};
  const button={click:save,setup(){return flag?menu:this}};
  if(edit)button.click=print;
  return button.setup().click()
}
export function shifted(flag=false){
  const menu={click:print};
  const button={click:save,setup(){return flag?menu:this}};
  button.click=print;
  menu.click=wrong;
  return button.setup().click()
}`;
  // The compiler supplies the same call signature in all five functions.
  // Only the first two install print on both possible receivers.
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['same', '9:9', '9:31', 'print', undefined, '2:0'],
    ['same', '9:9', '9:23', undefined, { method: 'setup@6:27#0' }, '7:27'],
    ['alias', '16:9', '16:31', 'print', undefined, '2:0'],
    ['alias', '16:9', '16:23', undefined, { method: 'setup@12:27#0' }, '13:27'],
    ['different', '22:9', '22:31', undefined, undefined, '2:0'],
    ['different', '22:9', '22:23', undefined, { method: 'setup@19:27#0' }, '20:27'],
    ['conditional', '28:9', '28:31', undefined, undefined, '2:0'],
    ['conditional', '28:9', '28:23', undefined, { method: 'setup@25:27#0' }, '26:27'],
    ['shifted', '35:9', '35:31', undefined, undefined, '2:0'],
    ['shifted', '35:9', '35:23', undefined, { method: 'setup@31:27#0' }, '32:27'],
  ]);
});

test('preserves the returned property while its installed callback can change', async () => {
  const source = `function save(){return 1}
function print(){return 2}
function click(){return 3}
function wrong(){return 4}
export function conditional(flag=false){
  const button={click:save,setup(){return this}};
  if(flag)button.click=print;
  return button.setup().click()
}
export function shadow(flag=false){
  const menu={click:wrong};
  const button={click:save,setup(){return this}};
  if(flag)button.click=print;
  return (button.setup)().click()
}
export function saved(flag=false){
  const button={click:save,setup(){return this}};
  if(flag)button.click=print;
  const item=button.setup();
  return item.click()
}
export function switcher(flag=false){
  const menu={click:wrong};
  const button={click:save,setup(){return flag?menu:this}};
  if(flag)button.click=print;
  return button.setup().click()
}
export function alias(flag=false){
  const button={click:save,setup(){return this}};
  const other=button;
  if(flag)other.click=print;
  return button.setup().click()
}
export function multiple(flag=false){
  const button={click:save,setup(){return this}};
  button.click=wrong;
  if(flag)button.click=print;
  return button.setup().click()
}`;
  // Only switcher can return a different receiver. A guard can
  // change the installed callback without changing its property.
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['conditional', '8:9', '8:31', ['save', 'print'], 'click@5:16'],
    ['conditional', '8:9', '8:23', undefined, { method: 'setup@5:27#0' }, '6:27'],
    ['shadow', '14:9', '14:33', ['save', 'print'], 'click@11:16'],
    ['shadow', '14:9', '14:25', undefined, { method: 'setup@11:27#0' }, '12:27'],
    ['saved', '19:13', '19:27', undefined, { method: 'setup@16:27#0' }, '17:27'],
    ['saved', '20:9', '20:21', ['save', 'print'], 'click@16:16'],
    ['switcher', '26:9', '26:31', undefined, undefined, '4:0'],
    ['switcher', '26:9', '26:23', undefined, { method: 'setup@23:27#0' }, '24:27'],
    ['alias', '32:9', '32:31', ['save', 'print'], 'click@28:16'],
    ['alias', '32:9', '32:23', undefined, { method: 'setup@28:27#0' }, '29:27'],
    ['multiple', '38:9', '38:31', ['wrong', 'print'], 'click@34:16'],
    ['multiple', '38:9', '38:23', undefined, { method: 'setup@34:27#0' }, '35:27'],
  ]);
});

test('orders adjacent callback writes around a replaced setup method', async () => {
  const source = `function save(){return 1}
function print(){return 2}
function open(){return 3}
function click(){return 4}
function setup(){return 5}
export function before(){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  menu.click=open;
  button.setup=()=>menu;
  return button.setup().click()
}
export function after(){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>menu;
  menu.click=open;
  return button.setup().click()
}
export function old(){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  button.click=open;
  button.setup=()=>menu;
  return button.setup().click()
}
export function again(){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>menu;
  button.setup=()=>button;
  return button.setup().click()
}
export function latest(){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>button;
  button.setup=()=>menu;
  return button.setup().click()
}
export function saved(){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>menu;
  menu.click=open;
  const saved=button.setup();
  return saved.click()
}
export function self(){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>button;
  button.click=open;
  return button.setup().click()
}
export function setter(){
  const menu={get click(){return print},set click(value){void value},setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>menu;
  menu.click=open;
  return button.setup().click()
}
export function unknown(flag=false){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>menu;
  if(flag)menu.click=open;
  return button.setup().click()
}`;
  // Setup now has an anonymous implementation. Its initial method and
  // the same-named free function must both stay out of the call graph.
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['before', '11:9', '11:31', 'open', 'click@6:14'],
    ['before', '11:9', '11:23', undefined, undefined, '8:27'],
    ['after', '18:9', '18:31', 'open', 'click@13:14'],
    ['after', '18:9', '18:23', undefined, undefined, '15:27'],
    ['old', '25:9', '25:31', 'print', 'click@20:14'],
    ['old', '25:9', '25:23', undefined, undefined, '22:27'],
    ['again', '32:9', '32:31', 'save', 'click@28:16'],
    ['again', '32:9', '32:23', undefined, undefined, '29:27'],
    ['latest', '39:9', '39:31', 'print', 'click@34:14'],
    ['latest', '39:9', '39:23', undefined, undefined, '36:27'],
    ['saved', '46:14', '46:28', undefined, undefined, '43:27'],
    ['saved', '47:9', '47:22', 'open', 'click@41:14'],
    ['self', '54:9', '54:31', 'open', 'click@50:16'],
    ['self', '54:9', '54:23', undefined, undefined, '51:27'],
    ['setter', '61:9', '61:31'],
    ['setter', '61:9', '61:23', undefined, undefined, '58:27'],
    ['unknown', '68:9', '68:31'],
    ['unknown', '68:9', '68:23', undefined, undefined, '65:27'],
  ]);
});

test('uses the installed method’s bindings across a local alias or shadow', async () => {
  const pair = `  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};`;
  const source = `function save(){return 1}
function print(){return 2}
function open(){return 3}
function click(){return 4}
function setup(){return 5}
export function alias(){
${pair}
  const old=menu;
  old.click=open;
  button.setup=()=>menu;
  return button.setup().click()
}
export function between(){
${pair}
  button.setup=()=>menu;
  const old=menu;
  old.click=open;
  return button.setup().click()
}
export function saved(){
${pair}
  const old=menu;
  button.setup=()=>menu;
  old.click=open;
  const item=button.setup();
  return item.click()
}
export function local(){
${pair}
  button.setup=()=>menu;
  {const menu={click:open};
  return button.setup().click()}
}
export function action(){
${pair}
  button.setup=()=>menu;
  {const print=open;
  return button.setup().click()}
}
export function store(){
${pair}
  const old=menu;
  old.click=open;
  button.setup=()=>menu;
  {const open=save;
  return button.setup().click()}
}
export function different(){
${pair}
  const old=button;
  old.click=open;
  button.setup=()=>menu;
  return button.setup().click()
}
export function setter(){
  const menu={get click(){return print},set click(value){void value},setup(){return this}};
  const button={click:save,setup(){return this}};
  const old=menu;
  old.click=open;
  button.setup=()=>menu;
  return button.setup().click()
}
export function shadow(){
${pair}
  button.setup=()=>menu;
  {const button={click:open,setup(){return this}};
  return button.setup().click()}
}
export function uncertain(flag=false){
${pair}
  let old=menu;
  if(flag)old=button;
  old.click=open;
  button.setup=()=>menu;
  return button.setup().click()
}`;
  // A write through old still targets its original object. A local
  // declaration at the call site cannot change what the arrow captured.
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['alias', '12:9', '12:31', 'open', 'click@6:14'],
    ['alias', '12:9', '12:23', undefined, undefined, '8:27'],
    ['between', '20:9', '20:31', 'open', 'click@14:14'],
    ['between', '20:9', '20:23', undefined, undefined, '16:27'],
    ['saved', '28:13', '28:27', undefined, undefined, '24:27'],
    ['saved', '29:9', '29:21', 'open', 'click@22:14'],
    ['local', '36:9', '36:31', 'print', 'click@31:14'],
    ['local', '36:9', '36:23', undefined, undefined, '33:27'],
    ['action', '43:9', '43:31', 'print', 'click@38:14'],
    ['action', '43:9', '43:23', undefined, undefined, '40:27'],
    ['store', '52:9', '52:31', 'open', 'click@45:14'],
    ['store', '52:9', '52:23', undefined, undefined, '47:27'],
    ['different', '60:9', '60:31', 'print', 'click@54:14'],
    ['different', '60:9', '60:23', undefined, undefined, '56:27'],
    ['setter', '68:9', '68:31'],
    ['setter', '68:9', '68:23', undefined, undefined, '64:27'],
    ['shadow', '75:9', '75:31', 'open', 'click@73:17', '3:0'],
    ['shadow', '75:9', '75:23', undefined, { method: 'setup@73:28#0' }, '74:28'],
    ['uncertain', '84:9', '84:31'],
    ['uncertain', '84:9', '84:23', undefined, undefined, '79:27'],
  ]);
});

test('resolves a setup installed inside a block on the captured receiver', async () => {
  const pair = `  const menu={click:print,side:save,setup(){return this}};
  const button={click:save,side:print,setup(){return this}};`;
  const source = `function save(){return 1}
function print(){return 2}
function open(){return 3}
function click(){return 4}
function setup(){return 5}
export function same(){
${pair}
  {button.setup=()=>menu;
  return button.setup().click()}
}
export function write(){
${pair}
  {const old=menu;old.click=open;button.setup=()=>menu;
  return button.setup().click()}
}
export function after(){
${pair}
  {const old=menu;button.setup=()=>old;old.click=open;
  return button.setup().click()}
}
export function between(){
${pair}
  {button.setup=()=>old;const old=menu;old.click=open;
  return button.setup().click()}
}
export function back(){
${pair}
  {const menu=button;menu.click=open;button.setup=()=>menu;
  return button.setup().click()}
}
export function hidden(){
${pair}
  {const print=menu;print.side=open;button.setup=()=>print;
  return button.setup().click()}
}
export function outer(){
${pair}
  const old=menu;old.click=open;button.setup=()=>old;
  return button.setup().click()
}
export function capture(edit=(item={click:save})=>{item.click=save}){
${pair}
  {const old=menu;old.click=open;button.setup=()=>old;edit(menu);
  return button.setup().click()}
}
export function setter(){
  const menu={get click(){return print},set click(value){void value},side:save,setup(){return this}};
  const button={click:save,side:print,setup(){return this}};
  {const old=menu;old.click=open;button.setup=()=>old;
  return button.setup().click()}
}
export function change(flag=false){
${pair}
  {let old=menu;if(flag)old=button;old.click=open;button.setup=()=>old;
  return button.setup().click()}
}`;
  // The arrow reads the alias on invocation. A property initialized
  // outside the block retains its original lexical binding.
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['same', '10:9', '10:31', 'print', 'click@6:14'],
    ['same', '10:9', '10:23', undefined, undefined, '8:38'],
    ['write', '16:9', '16:31', 'open', 'click@12:14'],
    ['write', '16:9', '16:23', undefined, undefined, '14:38'],
    ['after', '22:9', '22:31', 'open', 'click@18:14'],
    ['after', '22:9', '22:23', undefined, undefined, '20:38'],
    ['between', '28:9', '28:31', 'open', 'click@24:14'],
    ['between', '28:9', '28:23', undefined, undefined, '26:38'],
    ['back', '34:9', '34:31', 'open', 'click@31:16'],
    ['back', '34:9', '34:23', undefined, undefined, '32:38'],
    ['hidden', '40:9', '40:31', 'print', 'click@36:14'],
    ['hidden', '40:9', '40:23', undefined, undefined, '38:38'],
    ['outer', '46:9', '46:31', 'open', 'click@42:14'],
    ['outer', '46:9', '46:23', undefined, undefined, '44:38'],
    ['capture', '51:54', '51:64', undefined, undefined, '48:29'],
    ['capture', '52:9', '52:31'],
    ['capture', '52:9', '52:23', undefined, undefined, '50:38'],
    ['setter', '58:9', '58:31'],
    ['setter', '58:9', '58:23', undefined, undefined, '56:38'],
    ['change', '64:9', '64:31'],
    ['change', '64:9', '64:23', undefined, undefined, '62:38'],
  ]);
});

test('keeps the exact callback across a helper call beside a setup assignment', async () => {
  const source = (parameter: string) => `function save(){return 1}
function print(){return 2}
function open(){return 3}
function click(){return 4}
function setup(){return 5}
/** @param {{click:typeof save}} target */
function install(target${parameter}){target.click=open}
/** @param {{click:typeof save}} target */
function maybe(target${parameter},enabled=false){if(enabled)target.click=open}
export function after(){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>menu;menu.setup();
  return button.setup().click()
}
export function before(){
  const menu={click:print,setup(){this.click=save;return this}};
  const button={click:save,setup(){return this}};
  menu.setup();button.setup=()=>menu;
  return button.setup().click()
}
export function change(){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  install(menu);button.setup=()=>menu;
  return button.setup().click()
}
export function late(){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>menu;install(menu);
  return button.setup().click()
}
export function shadow(){
  const open=save;
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  install(menu);button.setup=()=>menu;
  return button.setup().click()
}
export function uncertain(flag=false){
  const menu={click:print,setup(){return this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>menu;maybe(menu,flag);
  return button.setup().click()
}
export function setter(flag=false){
  const menu={get click(){return flag?print:save},set click(value){void value},setup(){return this}};
  const button={click:save,setup(){return this}};
  install(menu);button.setup=()=>menu;
  return button.setup().click()
}
export function getter(flag=false){
  const menu={click:print,get setup(){this.click=flag?save:print;return ()=>this}};
  const button={click:save,setup(){return this}};
  button.setup=()=>menu;menu.setup();
  return button.setup().click()
}`;
  // The first two menu calls use the original menu method. The button
  // calls use its replacement, even though the signature stays the same.
  await assertInitialCallbackCalls(
    { 'typed.ts': source(':{click:typeof save}'), 'plain.js': source('') },
    [
      ['after', '13:24', '13:36', undefined, { method: 'setup@10:26#0' }, '11:26'],
      ['after', '14:9', '14:31', 'print', 'click@10:14'],
      ['after', '14:9', '14:23', undefined, undefined, '12:27'],
      ['before', '19:2', '19:14', undefined, { method: 'setup@16:26#0' }, '17:26'],
      ['before', '20:9', '20:31', 'save', 'click@16:14'],
      ['before', '20:9', '20:23', undefined, undefined, '18:27'],
      ['change', '25:2', '25:15', { local: 'install' }, undefined, '7:0'],
      ['change', '26:9', '26:31', 'open', 'click@22:14'],
      ['change', '26:9', '26:23', undefined, undefined, '24:27'],
      ['late', '31:24', '31:37', { local: 'install' }, undefined, '7:0'],
      ['late', '32:9', '32:31', 'open', 'click@28:14'],
      ['late', '32:9', '32:23', undefined, undefined, '30:27'],
      ['shadow', '38:2', '38:15', { local: 'install' }, undefined, '7:0'],
      ['shadow', '39:9', '39:31', 'open', 'click@35:14'],
      ['shadow', '39:9', '39:23', undefined, undefined, '37:27'],
      ['uncertain', '44:24', '44:40', { local: 'maybe' }, undefined, '9:0'],
      ['uncertain', '45:9', '45:31'],
      ['uncertain', '45:9', '45:23', undefined, undefined, '43:27'],
      ['setter', '50:2', '50:15', { local: 'install' }, undefined, '7:0'],
      ['setter', '51:9', '51:31'],
      ['setter', '51:9', '51:23', undefined, undefined, '49:27'],
      ['getter', '56:24', '56:36', undefined, undefined, '54:72'],
      ['getter', '57:9', '57:31'],
      ['getter', '57:9', '57:23', undefined, undefined, '55:27'],
    ],
  );
});

test('checks the reachable callback and original method separately after conditional setup', async () => {
  const source = `function first(){return 1}
function spare(){return 2}
function other(){return 3}
function go(){return 4}
function reset(){return 5}
export function choose(flag=false){
  const btn={go:first,reset(){return this}};
  btn.go=flag?first:spare;return btn.reset().go()
}
export function alias(flag=false){
  const btn={go:first,reset(){return this}};
  const copy=spare;btn.go=flag?copy:other;return btn.reset().go()
}
export function before(flag=false){
  if(flag)return;
  const btn={go:first,reset(){return this}};
  btn.go=flag?first:spare;return btn.reset().go()
}
export function inside(flag=false){
  if(flag){
    const btn={go:first,reset(){return this}};
    btn.go=flag?other:first;return btn.reset().go()
  }
}
export function sibling(flag=false){
  const alt={go:other,reset(){return this}};
  const btn={go:first,reset(){return alt}};
  btn.go=flag?first:spare;return btn.reset().go()
}
export function shared(flag=false){
  const alt={go:other,reset(){return this}};
  const btn={go:first,reset(){return alt}};
  if(flag)btn.reset=()=>alt;return btn.reset().go()
}
export function joined(flag=false){
  const alt={go:other,reset(){return this}};
  const btn={go:first,reset(){return flag?{go:spare}:alt}};
  if(flag)btn.reset=()=>alt;return btn.reset().go()
}
export function flipped(flag=false){
  const alt={go:other,reset(){return this}};
  const btn={go:first,reset(){return flag?alt:{go:spare}}};
  if(!flag)btn.reset=()=>alt;return btn.reset().go()
}
export function split(flag=false){
  const alt={go:other,reset(){return this}};
  const btn={go:first,reset(){return flag?alt:{go:spare}}};
  if(flag)btn.reset=()=>alt;return btn.reset().go()
}
export function update(flag=false){
  const alt={go:other,reset(){return this}};
  const btn={go:first,reset(){return alt}};
  if(flag)btn.reset=()=>{alt.go=spare;return alt};
  return btn.reset().go()
}
export function changed(flag=false){
  const btn={go:first,reset(){return this}};
  flag=false;btn.go=flag?first:spare;return btn.reset().go()
}`;
  // The property belongs to one object even when its callback can vary.
  // Replacing reset can preserve that object without preserving the method.
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['choose', '8:33', '8:49', ['first', 'spare'], 'go@6:13'],
    ['choose', '8:33', '8:44', undefined, { method: 'reset@6:22#0' }, '7:22'],
    ['alias', '12:49', '12:65', ['spare', 'other'], 'go@10:13'],
    ['alias', '12:49', '12:60', undefined, { method: 'reset@10:22#0' }, '11:22'],
    ['before', '17:33', '17:49', 'spare', 'go@15:13'],
    ['before', '17:33', '17:44', undefined, { method: 'reset@15:22#0' }, '16:22'],
    ['inside', '22:35', '22:51', 'other', 'go@20:15'],
    ['inside', '22:35', '22:46', undefined, { method: 'reset@20:24#0' }, '21:24'],
    ['sibling', '28:33', '28:49', 'other', 'go@25:13', '3:0'],
    ['sibling', '28:33', '28:44', undefined, { method: 'reset@26:22#0' }, '27:22'],
    ['shared', '33:35', '33:51', 'other', 'go@30:13', '3:0'],
    ['shared', '33:35', '33:46', undefined, undefined, '32:22'],
    ['joined', '38:35', '38:51', 'other', 'go@35:13', '2:0'],
    ['joined', '38:35', '38:46', undefined, undefined, '37:22'],
    ['flipped', '43:36', '43:52', 'other', 'go@40:13', '2:0'],
    ['flipped', '43:36', '43:47', undefined, undefined, '42:22'],
    ['split', '48:35', '48:51', undefined, undefined, '2:0'],
    ['split', '48:35', '48:46', undefined, undefined, '47:22'],
    ['update', '54:9', '54:25', undefined, undefined, '3:0'],
    ['update', '54:9', '54:20', undefined, undefined, '52:22'],
    ['changed', '58:44', '58:60', 'spare', 'go@56:13'],
    ['changed', '58:44', '58:55', undefined, { method: 'reset@56:22#0' }, '57:22'],
  ]);
});

test('does not assume both callback choices survive an earlier initializer', async () => {
  const source = (result: string) => `function first(){return 1}
function spare(){return 2}
function other(){return 3}
/** @returns {never} */ function stop()${result}{throw 1}
export function thrown(flag=false){const check=flag?true:(()=>{throw 1})();const btn={go:other,reset(){return this}};btn.go=flag?first:spare;return btn.reset().go();}
export function invoked(flag=false){const check=flag?true:stop();const btn={go:other,reset(){return this}};btn.go=flag?first:spare;return btn.reset().go();}
export function copied(flag=false){const guard=flag;const check=guard?stop():false;const btn={go:other,reset(){return this}};btn.go=flag?first:spare;return btn.reset().go();}
export function getter(flag=false){const obj={get v(){if(flag)throw 1;return 2}};const check=obj.v;const btn={go:other,reset(){return this}};btn.go=flag?first:spare;return btn.reset().go();}
export function destructured(flag=false){const obj={get v(){if(!flag)throw 1;return 2}};const {v}=obj;const btn={go:other,reset(){return this}};btn.go=flag?first:spare;return btn.reset().go();}
export function spread(flag=false){const check={...(flag?{}:stop())};const btn={go:other,reset(){return this}};btn.go=flag?first:spare;return btn.reset().go();}
export function key(flag=false){const check={[flag?"pass":stop()]:true};const btn={go:other,reset(){return this}};btn.go=flag?first:spare;return btn.reset().go();}
export function empty(flag=false){const btn={go:other,reset(){return this}};btn.go=flag?first:spare;return btn.reset().go();}
export function plain(flag=false){const guard=flag;const btn={go:other,reset(){return this}};btn.go=flag?first:spare;return btn.reset().go();}
export function alias(flag=false){const hold=spare;const btn={go:other,reset(){return this}};btn.go=flag?first:spare;return btn.reset().go();}
export function mixed(flag=false){const check=1, stopIfFalse=flag?true:stop();const btn={go:other,reset(){return this}};btn.go=flag?first:spare;return btn.reset().go();}`;
  // Only the three passive declarations let both inputs reach the call.
  // The other initializers can exit before reset. Never infer the dead arm.
  await assertInitialCallbackCalls({ 'typed.ts': source(':never'), 'plain.js': source('') }, [
    ['thrown', '5:57', '5:74', 'thrown.fn@4:58', undefined, '5:58'],
    ['thrown', '5:148', '5:164', undefined, undefined, '3:0'],
    ['thrown', '5:148', '5:159', undefined, { method: 'reset@4:95#0' }, '5:95'],
    ['invoked', '6:58', '6:64', { local: 'stop' }, undefined, '4:24'],
    ['invoked', '6:138', '6:154', undefined, undefined, '3:0'],
    ['invoked', '6:138', '6:149', undefined, { method: 'reset@5:85#0' }, '6:85'],
    ['copied', '7:70', '7:76', { local: 'stop' }, undefined, '4:24'],
    ['copied', '7:156', '7:172', undefined, undefined, '3:0'],
    ['copied', '7:156', '7:167', undefined, { method: 'reset@6:103#0' }, '7:103'],
    ['getter', '8:172', '8:188', undefined, undefined, '3:0'],
    ['getter', '8:172', '8:183', undefined, { method: 'reset@7:119#0' }, '8:119'],
    ['destructured', '9:175', '9:191', undefined, undefined, '3:0'],
    ['destructured', '9:175', '9:186', undefined, { method: 'reset@8:122#0' }, '9:122'],
    ['spread', '10:60', '10:66', { local: 'stop' }, undefined, '4:24'],
    ['spread', '10:142', '10:158', undefined, undefined, '3:0'],
    ['spread', '10:142', '10:153', undefined, { method: 'reset@9:89#0' }, '10:89'],
    ['key', '11:58', '11:64', { local: 'stop' }, undefined, '4:24'],
    ['key', '11:145', '11:161', undefined, undefined, '3:0'],
    ['key', '11:145', '11:156', undefined, { method: 'reset@10:92#0' }, '11:92'],
    ['empty', '12:107', '12:123', ['first', 'spare'], 'go@11:45', '3:0'],
    ['empty', '12:107', '12:118', undefined, { method: 'reset@11:54#0' }, '12:54'],
    ['plain', '13:124', '13:140', ['first', 'spare'], 'go@12:62', '3:0'],
    ['plain', '13:124', '13:135', undefined, { method: 'reset@12:71#0' }, '13:71'],
    ['alias', '14:124', '14:140', ['first', 'spare'], 'go@13:62', '3:0'],
    ['alias', '14:124', '14:135', undefined, { method: 'reset@13:71#0' }, '14:71'],
    ['mixed', '15:71', '15:77', { local: 'stop' }, undefined, '4:24'],
    ['mixed', '15:151', '15:167', undefined, undefined, '3:0'],
    ['mixed', '15:151', '15:162', undefined, { method: 'reset@14:98#0' }, '15:98'],
  ]);
});

test('selects the owner of both calls when a method returns a local object', async () => {
  const source = `function open(){return 1}
function save(){return 2}
function other(){return 3}
function click(){return 4}
export function unrelated(){return {click:click,setup:other}}
export function use(){
  const button = {
    click: save,
    setup() { return this }
  }
  return button.setup().click()
}
export function switchAction(){
  const button = { click: open, setup(){ this.click = save; return this } }
  return button.setup().click()
}
export function select(){
  const menu = { click: other }
  const button = { click: save, setup() { return menu } }
  return button.setup().click()
}
export function saveResult(){
  const button = { click: open, setup() { return this } }
  const saved = button.setup()
  return saved.click()
}
export function unknown(handler = open){
  const button = { click: save, setup(){ return {click:handler} } }
  return button.setup().click()
}`;
  // The signature stays on open in switchAction, but setup installs save.
  // A parameter default in unknown does not prove which callback was supplied.
  await assertInitialCallbackCalls({ 'buttons.ts': source, 'plain.js': source }, [
    ['use', '11:9', '11:31', 'save', 'click@7:4', '2:0'],
    ['use', '11:9', '11:23', undefined, { method: 'setup@8:4#0' }, '9:4'],
    ['switchAction', '15:9', '15:31', 'save', 'click@13:19'],
    ['switchAction', '15:9', '15:23', undefined, { method: 'setup@13:32#0' }, '14:32'],
    ['select', '20:9', '20:31', 'other', 'click@17:17', '3:0'],
    ['select', '20:9', '20:23', undefined, { method: 'setup@18:32#0' }, '19:32'],
    ['saveResult', '24:16', '24:30', undefined, { method: 'setup@22:32#0' }, '23:32'],
    ['saveResult', '25:9', '25:22', 'open', 'click@22:19'],
    ['unknown', '29:9', '29:31', undefined, 'setup@27:32.click@27:49'],
    ['unknown', '29:9', '29:23', undefined, { method: 'setup@27:32#0' }, '28:32'],
  ]);
});

test('distinguishes a receiver store from exposing the returned receiver', async () => {
  const source = `function first(){return 1}
function spare(){return 2}
function active(){return 3}
export function direct(){const old={go:first,apply(){this.go=spare;return this}};old.apply();return old.go()}
export function held(){const old={go:first,apply(){this.go=spare;return this}};const fn=old.go;old.apply();return fn()}
export function after(){const old={go:first,apply(){this.go=spare;return this}};old.apply();const fn=old.go;return fn()}
export function later(){const old={go:first,apply(){this.go=spare;return this}};old.apply().go=active;return old.go()}
export function leaked(){const old={go:first,apply(){this.go=spare;return this}};const ref=old.apply();ref.go=active;return old.go()}
export function possible(flag=false){const old={go:first,apply(){this.go=spare;return this}};if(flag)old.apply();return old.go()}`;
  // A write through the result or a conditional installation rules out
  // both the original signature and the writer as a unique callback.
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['direct', '4:81', '4:92', undefined, { method: 'apply@3:45#0' }, '4:45'],
    ['direct', '4:100', '4:108', 'spare'],
    ['held', '5:95', '5:106', undefined, { method: 'apply@4:43#0' }, '5:43'],
    ['held', '5:114', '5:118', 'first'],
    ['after', '6:80', '6:91', undefined, { method: 'apply@5:44#0' }, '6:44'],
    ['after', '6:115', '6:119', 'spare'],
    ['later', '7:80', '7:91', undefined, { method: 'apply@6:44#0' }, '7:44'],
    ['later', '7:109', '7:117'],
    ['leaked', '8:91', '8:102', undefined, { method: 'apply@7:45#0' }, '8:45'],
    ['leaked', '8:124', '8:132'],
    ['possible', '9:101', '9:112', undefined, { method: 'apply@8:57#0' }, '9:57'],
    ['possible', '9:120', '9:128'],
  ]);
});

test('orders stores through a returned private receiver without changing earlier reads', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function direct(){const src={go:first,mirror(){return this}};src.mirror().go=active;return src.go()}
export function saved(){const src={go:first,mirror(){return this}};const fn=src.go;src.mirror().go=active;return fn()}
export function after(){const src={go:first,mirror(){return this}};src.mirror().go=active;const fn=src.go;return fn()}
export function grouped(){const src={go:first,mirror(){return (this)}};((src.mirror()))['go']=active;return src.go()}
export function copied(){const src={go:first,mirror(){return this}};const copy={...src};const peer=copy;copy.mirror().go=active;return peer.go()}
export function original(){const src={go:first,mirror(){return this}};const copy={...src};const peer=copy;peer.mirror().go=active;return src.go()}
export function discarded(){const src={go:first,mirror(){return this}};src.mirror();return src.go()}
export function field(){const src={go:first,x:spare,mirror(){return this}};const go='x';src.mirror()[go]=active;return src.go()}
export function dead(){const src={go:first,mirror(){return this}};if(false)src.mirror().go=active;return src.go()}
export function leaked(){const src={go:first,mirror(){return this}};const holder=[src.mirror()];holder[0].go=active;return src.go()}
export function conditional(flag=false){const src={go:first,mirror(){return this}};if(flag)src.mirror().go=active;return src.go()}
export function dynamic(flag=false){const src={go:first,x:spare,mirror(){return this}};src.mirror()[flag?'go':'x']=active;const fn=src.go;return fn()}
export function hidden(){const src={go:first,mirror(){return this}};const fn=src.go;{const active=spare;src.mirror().go=active}return fn()}
export function replaced(){const src={go:first,mirror(){return this}};const other={go:spare,mirror(){return this}};src.mirror=()=>other;src.mirror().go=active;return src.go()}`;
  // Replacing mirror changes which object receives the store. The static
  // signature alone cannot establish a call to the original method.
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['direct', '4:68', '4:80', undefined, { method: 'mirror@3:45#0' }, '4:45'],
      ['direct', '4:98', '4:106', 'active'],
      ['saved', '5:83', '5:95', undefined, { method: 'mirror@4:44#0' }, '5:44'],
      ['saved', '5:113', '5:117', 'first'],
      ['after', '6:67', '6:79', undefined, { method: 'mirror@5:44#0' }, '6:44'],
      ['after', '6:113', '6:117', 'active'],
      ['grouped', '7:73', '7:85', undefined, { method: 'mirror@6:46#0' }, '7:46'],
      ['grouped', '7:108', '7:116', 'active'],
      ['copied', '8:104', '8:117', undefined, { method: 'mirror@7:45#0' }, '8:45'],
      ['copied', '8:135', '8:144', 'active'],
      ['original', '9:106', '9:119', undefined, { method: 'mirror@8:47#0' }, '9:47'],
      ['original', '9:137', '9:145', 'first'],
      ['discarded', '10:71', '10:83', undefined, { method: 'mirror@9:48#0' }, '10:48'],
      ['discarded', '10:91', '10:99', 'first'],
      ['field', '11:88', '11:100', undefined, { method: 'mirror@10:52#0' }, '11:52'],
      ['field', '11:119', '11:127', 'first'],
      ['dead', '12:75', '12:87', undefined, { method: 'mirror@11:43#0' }, '12:43'],
      ['dead', '12:105', '12:113', 'first'],
      ['leaked', '13:82', '13:94', undefined, { method: 'mirror@12:45#0' }, '13:45'],
      ['leaked', '13:123', '13:131'],
      ['conditional', '14:91', '14:103', undefined, { method: 'mirror@13:60#0' }, '14:60'],
      ['conditional', '14:121', '14:129'],
      ['dynamic', '15:87', '15:99', undefined, { method: 'mirror@14:64#0' }, '15:64'],
      ['dynamic', '15:145', '15:149'],
      ['hidden', '16:104', '16:116', undefined, { method: 'mirror@15:45#0' }, '16:45'],
      ['hidden', '16:134', '16:138', 'first'],
      ['replaced', '17:136', '17:148', undefined, undefined, '17:47'],
      ['replaced', '17:166', '17:174', 'first'],
    ],
    [
      ['direct', '4:39', '4:44', 'first'],
      ['direct', '4:84', '4:90', 'active'],
      ['saved', '5:38', '5:43', 'first'],
      ['saved', '5:99', '5:105', 'active'],
      ['after', '6:38', '6:43', 'first'],
      ['after', '6:83', '6:89', 'active'],
      ['grouped', '7:40', '7:45', 'first'],
      ['grouped', '7:94', '7:100', 'active'],
      ['copied', '8:39', '8:44', 'first'],
      ['copied', '8:121', '8:127', 'active'],
      ['original', '9:41', '9:46', 'first'],
      ['original', '9:123', '9:129', 'active'],
      ['discarded', '10:42', '10:47', 'first'],
      ['field', '11:38', '11:43', 'first'],
      ['field', '11:105', '11:111', 'active'],
      ['dead', '12:37', '12:42', 'first'],
      ['dead', '12:91', '12:97', 'active'],
      ['leaked', '13:39', '13:44', 'first'],
      ['leaked', '13:109', '13:115', 'active'],
      ['conditional', '14:54', '14:59', 'first'],
      ['conditional', '14:107', '14:113', 'active'],
      ['dynamic', '15:50', '15:55', 'first'],
      ['dynamic', '15:115', '15:121', 'active'],
      ['hidden', '16:39', '16:44', 'first'],
      ['replaced', '17:41', '17:46', 'first'],
      ['replaced', '17:152', '17:158', 'active'],
    ],
  );
});

test('evaluates a callback assignment in an optional key only on the present path', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
export function opposite(flag=false){const old={reset:first,side:first};const a=flag?[first]:undefined;const x=a?.[(old.reset=third).length];if(!flag)old.reset=other;return old.reset()}
export function same(flag=false){const old={reset:first,side:first};const a=flag?[first]:undefined;const x=a?.[(old.reset=third).length];if(flag)old.reset=other;return old.reset()}
export function reverse(flag=false){const old={reset:first,side:first};const a=flag?undefined:[first];const x=a?.[(old.reset=third).length];if(!flag)old.reset=other;return old.reset()}
export function alias(flag=false){const old={reset:first,side:first};const b=flag?[first]:null;const a=b;const x=a?.[(old.reset=third).length];if(!flag)old.reset=other;return old.reset()}
export function hidden(flag=false){const old={reset:first,side:first};const undefined=[first];const a=flag?[first]:undefined;const x=a?.[(old.reset=third).length];return old.reset()}
export function saved(flag=false){const old={reset:first,side:first};const a=flag?[first]:null;const x=a?.[(old.reset=third).length];if(!flag)old.reset=other;const saved=old.reset;return saved()}
export function flip(flag=false){const old={reset:first,side:first};const a=flag?[first]:undefined;flag=!flag;const x=a?.[(old.reset=third).length];if(flag)old.reset=other;return old.reset()}
export function otherArray(flag=false){const old={reset:first,side:first};const a=flag?[first]:undefined;const b=[first];const x=b?.[(old.reset=third).length];return old.reset()}
export function changed(flag=false){const old={reset:first,side:first};let a=flag?[first]:undefined;a=[first];const x=a?.[(old.reset=third).length];return old.reset()}
export function prior(flag=false){const old={reset:first,side:first};const a=flag?[first]:null;old.reset=other;const x=a?.[(old.reset=third).length];if(flag)old.reset=other;return old.reset()}
export function separate(flag=false){const old={reset:first,side:first};const a=flag?[first]:null;old.side=third;const x=a?.[(old.reset=third).length];if(flag)old.reset=other;return old.reset()}
export function read(flag=false){const old={reset:first,side:first};const a=flag?[first]:null;const key=old.reset;const x=a?.[(old.reset=third).length];if(!flag)old.reset=other;return old.reset()}
export function voided(flag=false){const old={reset:first,side:first};const a=flag?[first]:void 0;const x=a?.[(old.reset=third).length];if(flag)old.reset=other;return old.reset()}
export function multiple(flag=false){const old={reset:first,side:first};const a=flag?[first,third]:null;const x=a?.[(old.reset=third).length];if(!flag)old.reset=other;return old.reset()}
export function deep(flag=false){const old={reset:first,side:first};const a=flag?{x:[first]}:undefined;const x=a?.x[(old.reset=third).length];if(!flag)old.reset=other;return old.reset()}
export function sibling(flag=false){const old={reset:first,side:first};const a=flag?[first]:undefined;const x=a?.[(old.side=third).length];if(flag)old.reset=other;return old.reset()}
export function ignored(flag=false){const old={reset:first,side:first};const a=flag?[first]:undefined;void a?.[(old.reset=third).length];if(!flag)old.reset=other;return old.reset()}
export function sequence(flag=false){const old={reset:first,side:first};const a=flag?[first]:undefined;const x=a?.[(old.reset=third, 0)];if(!flag)old.reset=other;return old.reset()}
export function both(flag=false){const old={reset:first,side:first};const a=flag?[first]:[other];const x=a?.[(old.reset=third).length];if(flag)old.reset=other;return old.reset()}
export function alwaysTrue(flag=false){const old={reset:first,side:first};const a=flag?[first]:undefined;flag=true;const x=a?.[(old.reset=third).length];if(flag)old.reset=other;return old.reset()}
export function alwaysFalse(flag=false){const old={reset:first,side:first};const a=flag?[first]:null;flag=false;const x=a?.[(old.reset=third).length];if(flag)old.reset=other;return old.reset()}`;
  // The array choice is saved before evaluating the key. A subsequent
  // guard observes the current flag, including any intervening assignment.
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['opposite', '4:173', '4:184', ['other', 'third']],
    ['same', '5:168', '5:179', ['first', 'other']],
    ['reverse', '6:172', '6:183', ['other', 'first']],
    ['alias', '7:175', '7:186', ['other', 'third']],
    ['hidden', '8:170', '8:181', 'third'],
    ['saved', '9:187', '9:194', ['other', 'third']],
    ['flip', '10:179', '10:190', ['other', 'third']],
    ['otherArray', '11:166', '11:177', 'third'],
    ['changed', '12:155', '12:166', 'third'],
    ['prior', '13:180', '13:191', 'other'],
    ['separate', '14:182', '14:193', ['first', 'other']],
    ['read', '15:184', '15:195', ['other', 'third']],
    ['voided', '16:167', '16:178', ['first', 'other']],
    ['multiple', '17:174', '17:185', ['other', 'third']],
    ['deep', '18:174', '18:185', ['other', 'third']],
    ['sibling', '19:170', '19:181', ['first', 'other']],
    ['ignored', '20:169', '20:180', ['other', 'third']],
    ['sequence', '21:169', '21:180', ['other', 'third']],
    ['both', '22:166', '22:177', ['third', 'other']],
    ['alwaysTrue', '23:184', '23:195', 'other'],
    ['alwaysFalse', '24:181', '24:192', ['first', 'third']],
  ]);
});

test('retains saved callbacks on the original after a data spread', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function basic(){const src={go:first};const copy={...src};copy.go=active;const fn=src.go;return fn()}
export function peer(){const src={go:first,x:active};const copy={...src};const alias=copy;const fn=src.go;alias.go=spare;return fn()}
export function after(){const src={go:first,x:active};const copy={...src};const alias=copy;alias.go=spare;const fn=src.go;return fn()}
export function overlay(){const src={go:first};const copy={...src,go:spare};const alias=copy;alias.go=active;const fn=src.go;return fn()}
export function repeated(){const src={go:first};const a={...src};const b={...src};a.go=active;b.go=spare;const fn=src.go;return fn()}
export function moved(){const src={go:first,install(){this.go=active}};const copy={...src};const alias=copy;alias.install();const fn=src.go;return fn()}
export function original(){const src={go:first,install(){this.go=active}};const copy={...src};src.install();const fn=src.go;return fn()}
export function saved(){const src={go:first,install(){this.go=active}};const copy={...src};const fn=src.go;src.install();return fn()}
export function escaped(flag=false){const src={go:first};const copy={...src};const other=[src];if(flag)other[0].go=active;const fn=src.go;return fn()}
export function guarded(flag=false){const src={go:first};const copy={...src};if(flag)src.go=active;const fn=src.go;return fn()}
export function sideEffect(){const src={go:first,get x(){this.go=active;return spare}};const copy={...src};const fn=src.go;return fn()}
export function changed(){const src={go:first};const copy={...src};src.go=active;const fn=src.go;return fn()}
export function shadow(){const src={go:first};const copy={...src};{const src={go:spare};const fn=src.go;return fn()}}`;
  // A spread reads the source without sharing its identity. A later
  // method call can still change the source before the saved read.
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['basic', '4:103', '4:107', 'first'],
      ['peer', '5:128', '5:132', 'first'],
      ['after', '6:129', '6:133', 'first'],
      ['overlay', '7:132', '7:136', 'first'],
      ['repeated', '8:128', '8:132', 'first'],
      ['moved', '9:108', '9:123', undefined, { method: 'install@8:44#0' }, '9:44'],
      ['moved', '9:147', '9:151', 'first'],
      ['original', '10:94', '10:107', undefined, { method: 'install@9:47#0' }, '10:47'],
      ['original', '10:131', '10:135', 'active'],
      ['saved', '11:107', '11:120', undefined, { method: 'install@10:44#0' }, '11:44'],
      ['saved', '11:128', '11:132', 'first'],
      ['escaped', '12:145', '12:149'],
      ['guarded', '13:122', '13:126'],
      ['sideEffect', '14:130', '14:134'],
      ['changed', '15:104', '15:108', 'active'],
      ['shadow', '16:111', '16:115', 'spare', undefined, '3:0'],
    ],
    [
      ['basic', '4:38', '4:43', 'first'],
      ['basic', '4:73', '4:79', 'active'],
      ['peer', '5:37', '5:42', 'first'],
      ['peer', '5:45', '5:51', 'active'],
      ['after', '6:38', '6:43', 'first'],
      ['after', '6:46', '6:52', 'active'],
      ['overlay', '7:40', '7:45', 'first'],
      ['overlay', '7:102', '7:108', 'active'],
      ['repeated', '8:41', '8:46', 'first'],
      ['repeated', '8:87', '8:93', 'active'],
      ['moved', '9:38', '9:43', 'first'],
      ['original', '10:41', '10:46', 'first'],
      ['saved', '11:38', '11:43', 'first'],
      ['escaped', '12:50', '12:55', 'first'],
      ['escaped', '12:115', '12:121', 'active'],
      ['guarded', '13:50', '13:55', 'first'],
      ['guarded', '13:92', '13:98', 'active'],
      ['sideEffect', '14:43', '14:48', 'first'],
      ['changed', '15:40', '15:45', 'first'],
      ['changed', '15:74', '15:80', 'active'],
      ['shadow', '16:39', '16:44', 'first'],
    ],
  );
});

test('keeps intervening writes and read scopes across receiver replacements', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
function third(){return 4}
export function bare(flag=false){let src={go:first},seed=(src.go=third);if(flag)src={go:active};return src.go()}
export function shadow(flag=false){let src={go:first};src.go=third;const copy={...src};const reset=()=>{src={go:active}};{const src={go:spare};reset();return src.go()}}
export function original(flag=false){let src={go:first};src.go=third;const copy={...src};const reset=()=>{src={go:active}};reset();return src.go()}
export function transfer(flag=false){let src={go:first};src.go=third;const copy={...src};const reset=()=>{src={go:active}};{reset();return src.go()}}
export function branch(){let src={go:first};src.go=spare;const apply=()=>{src={go:active}};if(true){const src={go:spare};apply();return src.go()}return 0}
export function block(flag=false){let src={go:first};src.go=third;const copy={...src};const reset=()=>{src={go:active}};{const src={go:spare};{reset();const f=src.go;return f()}}}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['bare', '5:103', '5:111', ['third', 'active']],
    ['shadow', '6:143', '6:150', 'shadow.reset@5:87', undefined, '6:99'],
    ['shadow', '6:158', '6:166', 'spare', 'go@5:133', '3:0'],
    ['original', '7:123', '7:130', 'original.reset@6:89', undefined, '7:101'],
    ['original', '7:138', '7:146', 'active'],
    ['transfer', '8:124', '8:131', 'transfer.reset@7:89', undefined, '8:101'],
    ['transfer', '8:139', '8:147', 'active'],
    ['branch', '9:121', '9:128', 'branch.apply@8:57', undefined, '9:69'],
    ['branch', '9:136', '9:144', 'spare', 'go@8:111', '3:0'],
    ['block', '10:143', '10:150', 'block.reset@9:86', undefined, '10:98'],
    ['block', '10:173', '10:176', 'spare', undefined, '3:0'],
  ]);
});

test('checks whether a logical assignment actually replaces the earlier receiver', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function fallback(flag=false){let src={go:first};const copy={...src};if(flag)src||={go:active};else src={go:spare};return src.go()}
export function definite(flag=false){let src={go:first};const copy={...src};if(flag)src={go:active};else src={go:spare};return src.go()}
export function separate(flag=false,other=false){let src={go:first};if(other)src??={go:spare};const copy={...src};if(flag)src={go:active};return src.go()}
export function reset(flag=false,other=false){let src={go:first};if(other)src={go:spare};const copy={...src};if(flag)src={go:active};return src.go()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['fallback', '4:129', '4:137', ['first', 'spare']],
    ['definite', '5:127', '5:135', ['active', 'spare']],
    ['separate', '6:145', '6:153', ['first', 'active']],
    ['reset', '7:140', '7:148', ['first', 'spare', 'active']],
  ]);
});

test('keeps replacement objects separate from earlier writes and their snapshots', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
function third(){return 4}
function go(){return 5}
export function either(flag=false){let src={go:first};src.go=third;const copy={...src};src=flag?{go:active}:{go:spare};return src.go()}
export function saved(flag=false){let src={go:first};src.go=third;const copy={...src};if(flag)src={go:active};else src={go:spare};const f=src.go;return f()}
export function choices(flag=false,other=false){let src={go:first};if(other)src={go:spare};const copy={...src};const peer=copy;if(flag)src={go:active};return src.go()}
export function last(){let src={go:first};src.go=third;const copy={...src};src={go:active};src={go:spare};const f=src.go;return f()}
export function shadow(){let src={go:first};src.go=third;const copy={...src};src={go:active};{const src={go:spare};return src.go()}}
export function separate(){let src={go:first};src.go=third;const copy={...src};const peer=copy;src={go:active};peer.go=spare;const f=src.go;return f()}
export function distinct(){let src={go:first};src.go=third;const copy={...src};src={go:active};copy.go=spare;const f=src.go;return f()}
export function closure(){let src={go:first};src.go=third;const copy={...src};const apply=()=>{src={go:active}};apply();return src.go()}
export function frozen(){let src={go:first};const copy={...src};src={go:active};const f=src.go;src.go=spare;return f()}
export function stale(){let src={go:first};const copy={...src};src={go:active};src.go=spare;return src.go()}
export function pending(flag=false){let src={go:first};const copy={...src};if(flag)src={go:active};return copy.go()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['either', '6:126', '6:134', ['active', 'spare']],
    ['saved', '7:152', '7:155', ['active', 'spare']],
    ['choices', '8:158', '8:166', ['first', 'active', 'spare']],
    ['last', '9:128', '9:131', 'spare'],
    ['shadow', '10:122', '10:130', 'spare', 'go@9:105', '3:0'],
    ['separate', '11:147', '11:150', 'active'],
    ['distinct', '12:131', '12:134', 'active'],
    ['closure', '13:112', '13:119', 'closure.apply@12:78', undefined, '13:90'],
    ['closure', '13:127', '13:135', 'active'],
    ['frozen', '14:115', '14:118', 'active'],
    ['stale', '15:99', '15:107', 'spare'],
    ['pending', '16:106', '16:115', 'first'],
  ]);
});

test('rejects name-only targets when a getter or setter can change a rebound member', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
function third(){return 4}
function go(){return 5}
export function accessor(flag=false){let src={go:first,get x(){this.go=spare;return 1}};const copy={...src};if(flag)src={go:active,get x(){return 1}};return src.go()}
export function side(){let src={go:first};const proxy={get value(){return third},set value(v){src.go=v}};const copy={...src};src={go:active};proxy.value=spare;return src.go()}
export function guarded(flag=false){let src={go:first};const copy={...src};if(flag)src={go:active};else src={go:spare};const f=src.go;return f()}
export function unknown(flag=false,k='go'){let src={go:first};const copy={...src};src=flag?{go:active,[k]:third}:{go:spare};return src.go()}
export function retry(flag=false){let src={go:first};const copy={...src};if(flag)src={go:active};else src={go:spare};src.go=third;return src.go()}`;
  await assertInitialCallbackCalls({ 'controls.ts': source, 'example.js': source }, [
    ['accessor', '6:157', '6:165'],
    ['side', '7:166', '7:174'],
    ['guarded', '8:141', '8:144', ['active', 'spare']],
    ['unknown', '9:131', '9:139'],
    ['retry', '10:137', '10:145', 'third'],
  ]);
});

test('replaces the members of a factory result without a same-named literal elsewhere', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
function third(){return 4}
function go(){return 5}
function factory(){return {go:first}}
export function renewed(flag=false){let src=factory();const copy={...src};src=flag?{go:active}:{go:spare};return src.go()}
export function updated(){let src=factory();const copy={...src};src.go=spare;src={go:active};const f=src.go;return f()}`;
  const files = { 'calls.ts': source, 'calls-js.js': source };
  const signatures = await choiceSignatures(files);
  const expected: string[] = [];
  const spans: string[] = [];
  for (const file of Object.keys(files)) {
    assert.deepEqual(
      signatures
        .filter((site) => site.file === file)
        .map(({ start, end, target }) => [start, end, target]),
      [
        ['7:44', '7:53', file + '#6:0'],
        ['7:113', '7:121', file + '#1:0'],
        ['8:34', '8:43', file + '#6:0'],
        ['8:115', '8:118', file + '#1:0'],
      ],
    );
    const fn = 'Function:' + file + ':';
    for (const [caller, target, at] of [
      ['renewed', 'factory', ''],
      ['updated', 'factory', ''],
      ['renewed', 'active', ':7:113:7:121'],
      ['renewed', 'spare', ':7:113:7:121'],
      ['updated', 'active', ':8:115:8:118'],
    ]) {
      expected.push(fn + caller + ' -> ' + fn + target);
      spans.push('rel:CALLS:' + fn + caller + '->' + fn + target + at);
    }
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const id of spans) assert.ok(graph.getRelationship(id), id);
  });
});

test('preserves the spread allocation when its private source is rebound', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function source(){let src={go:first};const copy={...src};src={go:active};return src.go()}
export function snapshot(){let src={go:first};const copy={...src};src={go:active};return copy.go()}
export function saved(){let src={go:first};const copy={...src};const fn=src.go;src={go:active};return fn()}
export function after(){let src={go:first};const copy={...src};src={go:active};const fn=src.go;return fn()}
export function alias(){let src={go:first};const copy={...src};const peer=copy;src={go:active};const fn=peer.go;return fn()}
export function moved(){let src={go:first};const copy={...src};const peer=copy;const old=src;src={go:active};old.go=spare;return copy.go()}
export function conditional(flag=false){let src={go:first};const copy={...src};const peer=copy;if(flag)src={go:active};else src={go:spare};return peer.go()}
export function redeclared(){var src={go:first};const copy={...src};const peer=copy;src={go:active};return peer.go()}
export function distinct(){let src={go:spare};const copy={...src};src={go:active};return copy.go()}
export function ambiguous(flag=false){let src={go:first};const copy={...src};if(flag)src={go:active};return src.go()}
export function replaced(flag=false){let src={go:first};if(flag)src={go:active};const copy={...src};src={go:spare};return copy.go()}
export function getter(flag=false){let src={get go(){return flag?active:first}};const copy={...src};src={go:spare};return copy.go()}
export function dynamic(flag=false){let src={go:first,x:spare,[flag?'go':'x']:active};const copy={...src};src={go:spare,x:active};return copy.go()}
export function shadow(){let src={go:first};const copy={...src};src={go:active};{const copy={go:spare};return copy.go()}}
export function captured(){let src={go:first};src.go=active;const copy={...src};const fn=src.go;src={go:spare};return fn()}
export function mutated(){let src={go:first};src.go=active;const copy={...src};const peer=copy;src={go:spare};return peer.go()}
export function fresh(){let src={go:first};src.go=active;const copy={...src};const peer=copy;src={go:spare};const fn=src.go;return fn()}
export function readBack(){let src={go:first};src.go=active;const copy={...src};src={go:spare};const fn=copy.go;return fn()}`;
  await assertInitialCallbackCalls(
    { 'typed.ts': source, 'plain.js': source },
    [
      ['source', '4:87', '4:95', 'active'],
      ['snapshot', '5:89', '5:98', 'first'],
      ['saved', '6:102', '6:106', 'first'],
      ['after', '7:102', '7:106', 'active'],
      ['alias', '8:119', '8:123', 'first'],
      ['moved', '9:129', '9:138', 'first'],
      ['conditional', '10:146', '10:155', 'first'],
      ['redeclared', '11:107', '11:116', 'first'],
      ['distinct', '12:89', '12:98', 'spare', undefined, '3:0'],
      ['ambiguous', '13:108', '13:116', ['first', 'active']],
      ['replaced', '14:122', '14:131'],
      ['getter', '15:122', '15:131'],
      ['dynamic', '16:137', '16:146'],
      ['shadow', '17:110', '17:119', 'spare', 'go@16:93', '3:0'],
      ['captured', '18:118', '18:122', 'active'],
      ['mutated', '19:117', '19:126', 'active'],
      ['fresh', '20:131', '20:135', 'spare'],
      ['readBack', '21:119', '21:123', 'active'],
    ],
    [
      ['source', '4:37', '4:42', 'first'],
      ['source', '4:72', '4:78', 'active'],
      ['snapshot', '5:39', '5:44', 'first'],
      ['snapshot', '5:74', '5:80', 'active'],
      ['saved', '6:36', '6:41', 'first'],
      ['saved', '6:87', '6:93', 'active'],
      ['after', '7:36', '7:41', 'first'],
      ['after', '7:71', '7:77', 'active'],
      ['alias', '8:36', '8:41', 'first'],
      ['alias', '8:87', '8:93', 'active'],
      ['moved', '9:36', '9:41', 'first'],
      ['moved', '9:101', '9:107', 'active'],
      ['moved', '9:116', '9:121', 'spare'],
      ['conditional', '10:52', '10:57', 'first'],
      ['conditional', '10:111', '10:117', 'active'],
      ['conditional', '10:132', '10:137', 'spare'],
      ['redeclared', '11:41', '11:46', 'first'],
      ['redeclared', '11:92', '11:98', 'active'],
      ['distinct', '12:39', '12:44', 'spare'],
      ['distinct', '12:74', '12:80', 'active'],
      ['ambiguous', '13:50', '13:55', 'first'],
      ['ambiguous', '13:93', '13:99', 'active'],
      ['replaced', '14:49', '14:54', 'first'],
      ['replaced', '14:72', '14:78', 'active'],
      ['replaced', '14:108', '14:113', 'spare'],
      ['getter', '15:108', '15:113', 'spare'],
      ['dynamic', '16:48', '16:53', 'first'],
      ['dynamic', '16:56', '16:61', 'spare'],
      ['dynamic', '16:78', '16:84', 'active'],
      ['dynamic', '16:114', '16:119', 'spare'],
      ['dynamic', '16:122', '16:128', 'active'],
      ['shadow', '17:37', '17:42', 'first'],
      ['shadow', '17:72', '17:78', 'active'],
      ['shadow', '17:96', '17:101', 'spare'],
      ['captured', '18:39', '18:44', 'first'],
      ['captured', '18:53', '18:59', 'active'],
      ['captured', '18:104', '18:109', 'spare'],
      ['mutated', '19:38', '19:43', 'first'],
      ['mutated', '19:52', '19:58', 'active'],
      ['mutated', '19:103', '19:108', 'spare'],
      ['fresh', '20:36', '20:41', 'first'],
      ['fresh', '20:50', '20:56', 'active'],
      ['fresh', '20:101', '20:106', 'spare'],
      ['readBack', '21:39', '21:44', 'first'],
      ['readBack', '21:53', '21:59', 'active'],
      ['readBack', '21:88', '21:93', 'spare'],
    ],
  );
});

test('orders writes across aliases of a private spread and keeps earlier saved callbacks', async () => {
  const source = (parameter: string) => `function first(){return 1}
function active(){return 2}
function spare(){return 3}
function third(){return 4}
export function lastAlias(){const src={go:first};const copy={...src};const peer=copy;copy.go=active;peer.go=spare;return copy.go()}
export function lastOwner(){const src={go:first,x:third};src.go=active;const copy={...src};const peer=copy;peer.go=spare;copy.go=first;return peer.go()}
export function chain(){const src={go:first};const copy={...src};const peer=copy;peer.go=spare;const other=peer;other.go=active;return peer.go()}
export function writer(){const src={go:first,install(){this.go=active}};const copy={...src};const peer=copy;peer.go=spare;peer.install();return peer.go()}
export function saved(){const src={go:first,x:third};const copy={...src};const peer=copy;const fn=copy.go;peer.go=spare;return fn()}
export function after(){const src={go:first,x:third};const copy={...src};const peer=copy;if(true)peer.go=spare;const fn=copy.go;return fn()}
export function both(flag=false){const src={go:first};const copy={...src};const peer=copy;if(flag)peer.go=spare;else peer.go=active;return peer.go()}
export function maybe(flag=false){const src={go:first};const copy={...src};const peer=copy;if(flag)peer.go=spare;return peer.go()}
export function written(flag=false){const src={go:first,x:third};src.go=active;const copy={...src};const peer=copy;if(flag)peer.go=spare;return copy.go()}
export function overlay(flag=false){const src={go:first,x:third};const copy={...src,go:third};const peer=copy;if(flag)peer.go=spare;else copy.go=active;return copy.go()}
export function getter(flag=false){const src={get go(){return first},x:third};const copy={...src};const peer=copy;if(flag){peer.go=active;copy.go=spare}else peer.go=third;return peer.go()}
/** @param {typeof first} next */
export function unknown(next${parameter}){
const src={go:first,x:third};const copy={...src};const peer=copy;copy.go=spare;peer.go=next;return copy.go()}
export function opaque(flag=false){const src={get go(){return flag?first:active}};const copy={...src};const peer=copy;peer.go=spare;copy.go=third;return peer.go()}
export function repeat(flag=false){const src={get go(){return first},x:third};const copy={...src};const peer=copy;if(flag)peer.go=active;if(flag)copy.go=spare;const run=peer.go;return run()}
export function selected(flag=false){const src={go:first};const copy={...src};const peer=copy;if(flag)peer.go=flag?active:third;else copy.go=flag?first:spare;return peer.go()}`;
  const files = { 'typed.ts': source(':typeof first'), 'plain.js': source('') };
  // TypeScript retains the initial signature even when stores replace the value.
  // Only the copy and its aliases share writes after the spread.
  await assertInitialCallbackCalls(
    files,
    [
      ['lastAlias', '5:121', '5:130', 'spare'],
      ['lastOwner', '6:142', '6:151', 'first'],
      ['chain', '7:135', '7:144', 'active'],
      ['writer', '8:122', '8:136', undefined, { method: 'install@7:45#0' }, '8:45'],
      ['writer', '8:144', '8:153', 'active'],
      ['saved', '9:127', '9:131', 'first'],
      ['after', '10:135', '10:139', 'spare'],
      ['both', '11:139', '11:148', ['spare', 'active']],
      ['maybe', '12:120', '12:129', ['first', 'spare']],
      ['written', '13:144', '13:153', ['active', 'spare']],
      ['overlay', '14:159', '14:168', ['active', 'spare'], undefined, '4:0'],
      ['getter', '15:178', '15:187', ['spare', 'third']],
      ['unknown', '18:99', '18:108'],
      ['opaque', '19:153', '19:162', 'third'],
      ['repeat', '20:184', '20:189', ['first', 'spare']],
      ['selected', '21:165', '21:174', ['active', 'spare']],
    ],
    [
      ['lastAlias', '5:93', '5:99', 'active'],
      ['lastOwner', '6:115', '6:120', 'spare'],
      ['chain', '7:121', '7:127', 'active'],
      ['saved', '9:114', '9:119', 'spare'],
      ['written', '13:72', '13:78', 'active'],
      ['overlay', '14:87', '14:92', 'third'],
      ['getter', '15:131', '15:137', 'active'],
      ['unknown', '18:73', '18:78', 'spare'],
      ['opaque', '19:140', '19:145', 'third'],
      ['repeat', '20:130', '20:136', 'active'],
      ['selected', '21:51', '21:56', 'first'],
    ],
  );
});

test('reads the final spread after a call without borrowing unrelated methods', async () => {
  const source = (receiver: string) => `function first(){return 1}
function active(){return 2}
function spare(){return 3}
function decoy(){return 4}
/** @this {{go: typeof first, next: typeof first}} */
function install(${receiver}){this.go=this.next}
function reset(){}
export function overwritten(next=active){const src={go:first,next,install:install};const peer={next:spare};src.install();const copy={...peer,...src};return copy.go()}
export function repeated(next=active){const src={go:first,next,install:install};src.install();const copy={...src,...src};return copy.go()}
export function separate(next=active){const src={go:first,next,install:install};const copy={...src,...src};src.install();return copy.go()}
export function mixed(next=active){const src={go:first,apply(){this.apply=reset;this.go=next}};const peer={x:active};src.apply();const copy={...src,...peer};return copy.go()}
export function unrelated(){const src={get apply(){return reset}};const copy={...src,apply:decoy};const alias=copy;return alias.apply}
export function later(){const src={go:first,apply(){this.go=active}};const a={...src};src.go=spare;a.apply();const b={...src};return b.go()}
export function scalar(next=active){const src={go:first,apply(){this.apply=reset;this.go=next}};const value=1;src.apply();const copy={...src,value};return copy.go()}
export function effect(update=reset){const src={go:first,apply(){this.apply=reset;this.go=active}};const peer={x:(src.apply=update)};src.apply();const copy={...src,...peer};return copy.go()}
export function hidden(update=reset){const src={go:first,apply(){this.apply=reset;this.go=active}};const peer={...{x:(src.apply=update)},x:active};src.apply();const copy={...src,...peer};return copy.go()}`;
  const files = {
    'typed.ts': source('this:{go:typeof first,next:typeof first}'),
    'plain.js': source(''),
  };
  // The compiler keeps first's signature after install writes the caller's callback.
  // A copy made before the call still owns first. A later copy sees the explicit write.
  await assertInitialCallbackCalls(
    files,
    [
      ['overwritten', '8:107', '8:120', 'install', 'install@7:66', '6:0'],
      ['overwritten', '8:156', '8:165'],
      ['repeated', '9:80', '9:93', 'install', 'install@8:63', '6:0'],
      ['repeated', '9:128', '9:137'],
      ['separate', '10:107', '10:120', 'install', 'install@9:63', '6:0'],
      ['separate', '10:128', '10:137', 'first'],
      ['mixed', '11:117', '11:128', undefined, { method: 'apply@10:55#0' }, '11:55'],
      ['mixed', '11:164', '11:173'],
      ['later', '13:99', '13:108', undefined, { method: 'apply@12:44#0' }, '13:44'],
      ['later', '13:133', '13:139', 'spare'],
      ['scalar', '14:110', '14:121', undefined, { method: 'apply@13:56#0' }, '14:56'],
      ['scalar', '14:155', '14:164'],
      ['effect', '15:133', '15:144', undefined, undefined, '15:57'],
      ['effect', '15:180', '15:189'],
      ['hidden', '16:147', '16:158', undefined, undefined, '16:57'],
      ['hidden', '16:194', '16:203'],
    ],
    [
      ['overwritten', '8:100', '8:105', 'spare'],
      ['mixed', '11:49', '11:54', 'first'],
      ['unrelated', '12:91', '12:96', 'decoy'],
      ['later', '13:93', '13:98', 'spare'],
      ['hidden', '16:139', '16:145', 'active'],
    ],
  );
});

test('isolates repeated object spreads and tracks writes through a local alias', async () => {
  const source = (receiver: string) => `function first(){return 1}
function active(){return 2}
function spare(){return 3}
/** @this {{go: typeof first}} */
function install(${receiver}){this.go=spare}
function idle(){}
export function written(){const src={go:first,install(){this.go=active}};const a={...src};const b={...src};a.install();return a.go()}
export function untouched(){const src={go:first,install(){this.go=active}};const a={...src};const b={...src};a.install();return b.go()}
export function sibling(){const src={go:first,install(){this.go=active}};const a={...src};const b={...src};a.install=install;a.install();b.install();return b.go()}
export function changed(){const src={go:first,install:idle};const a={...src};const b={...src};a.install=install;a.install();b.install();const saved=a.go;return saved()}
export function mixed(){const src={go:first,install(){this.go=active}};const copy={x:spare,...src};const alias=copy;alias.install();return alias.go()}
export function later(){const src={go:first,install(){this.go=active}};const copy={...src};const alias=copy;copy.go=spare;alias.install();return copy.go()}
export function original(){let src={go:first,install(){this.go=active}};src.go=spare;const moved={...src};moved.install();return src.go()}
export function opaque(){let src={go:first,apply(){this.go=active}};src.apply=function(){this.go=spare};const moved={...src};moved.apply();return moved.go()}
export function ambiguous(flag=false){const src={go:first,apply:install};if(flag)src.apply=function(){this.go=active};const moved={...src};moved.apply();const saved=moved.go;return saved()}
export function unproved(flag=false){const src={go:first,apply(){this.go=active}};const a={...src};const b={...src};if(flag)a.apply();return a.go()}
export function captured(){const src={go:first,apply(){src.go=active}};const a={...src};a.apply();const b={...src};return b.go()}
export function rebound(){const src={go:first,apply(){this.apply=install}};const a={...src};const b={...src};a.apply();a.apply();return a.go()}`;
  const files = { 'typed.ts': source('this:{go:typeof first}'), 'plain.js': source('') };
  await assertInitialCallbackCalls(
    files,
    [
      ['written', '7:107', '7:118', undefined, { method: 'install@6:46#0' }, '7:46'],
      ['written', '7:126', '7:132', 'active'],
      ['untouched', '8:109', '8:120', undefined, { method: 'install@7:48#0' }, '8:48'],
      ['untouched', '8:128', '8:134', 'first'],
      ['sibling', '9:125', '9:136', 'install', undefined, '9:46'],
      ['sibling', '9:137', '9:148', undefined, { method: 'install@8:46#0' }, '9:46'],
      ['sibling', '9:156', '9:162', 'active'],
      ['changed', '10:112', '10:123', 'install', undefined, '6:0'],
      ['changed', '10:124', '10:135', 'idle', undefined, '6:0'],
      ['changed', '10:160', '10:167', 'spare'],
      ['mixed', '11:116', '11:131', undefined, { method: 'install@10:44#0' }, '11:44'],
      ['mixed', '11:139', '11:149', 'active'],
      ['later', '12:122', '12:137', undefined, { method: 'install@11:44#0' }, '12:44'],
      ['later', '12:145', '12:154', 'active'],
      ['original', '13:106', '13:121', undefined, { method: 'install@12:45#0' }, '13:45'],
      ['original', '13:129', '13:137', 'spare'],
      ['opaque', '14:125', '14:138', undefined, undefined, '14:43'],
      ['opaque', '14:146', '14:156'],
      ['ambiguous', '15:139', '15:152', undefined, undefined, '5:0'],
      ['ambiguous', '15:181', '15:188'],
      ['unproved', '16:124', '16:133', undefined, { method: 'apply@15:57#0' }, '16:57'],
      ['unproved', '16:141', '16:147'],
      ['captured', '17:88', '17:97', undefined, undefined, '17:47'],
      ['captured', '17:122', '17:128'],
      ['rebound', '18:109', '18:118', undefined, { method: 'apply@17:46#0' }, '18:46'],
      ['rebound', '18:119', '18:128', 'install', undefined, '18:46'],
      ['rebound', '18:136', '18:142'],
    ],
    [
      ['sibling', '9:117', '9:124', 'install'],
      ['changed', '10:54', '10:58', 'idle'],
      ['changed', '10:104', '10:111', 'install'],
      ['later', '12:116', '12:121', 'spare'],
      ['original', '13:79', '13:84', 'spare'],
      ['ambiguous', '15:110', '15:116', 'active'],
    ],
  );
});

test('keeps opaque spread keys away from same-name properties in other files', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function decoy(){return 3}
export function selected(){const src={get go(){return active}};const copy={...src,go:first};return copy.go()}
export function opaque(flag=false){const src={get go(){return flag?first:active}};const copy={...src,extra:decoy};return copy.go()}
export function repeated(flag=false){const src={get go(){return flag?first:active}};const copy={...src,...src};return copy.go()}
export function other(flag=false){const src={get go(){return flag?first:active},x:decoy};const copy={...src};copy.x=active;return copy.go()}
export function alias(flag=false){const src={get go(){return flag?first:active}};const copy={...src};const peer=copy;void peer;return copy.go()}`;
  const files = { 'typed.ts': source, 'peer.ts': source, 'plain.js': source, 'other.js': source };
  await assertInitialCallbackCalls(
    files,
    [
      ['selected', '4:99', '4:108', 'first', 'go@3:82'],
      ['opaque', '5:121', '5:130'],
      ['repeated', '6:118', '6:127'],
      ['other', '7:130', '7:139'],
      ['alias', '8:134', '8:143'],
    ],
    [
      ['selected', '4:85', '4:90', 'first'],
      ['opaque', '5:107', '5:112', 'decoy'],
      ['other', '7:82', '7:87', 'decoy'],
    ],
  );
});

test('invokes a copied method on the spread receiver and preserves the declaration', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function install(){return 3}
export function direct(){const src={go:first,install(){this.go=active}};const copy={...src};copy.install();return copy.go()}
export function saved(){const src={go:first,install(){this.go=active}};const copy={...src};const f=copy.go;copy.install();return f()}
export function alias(){const src={go:first,install(){this.go=active}};const copy={...src};const peer=copy;peer.install();const f=copy.go;return f()}
export function recent(){const src={go:first,install(){this.go=active}};const copy={...src};copy.install();copy.go=install;return copy.go()}
export function prior(){const src={go:first,install(){this.go=active}};const copy={...src};copy.go=install;copy.install();return copy.go()}
export function uncertain(flag=false){const src={go:first,install(){this.go=active}};const copy={...src};if(flag)copy.install();return copy.go()}
export function source(flag=false){const src={go:first,install(){this.go=active}};if(flag)src.install();const copy={...src};return copy.go()}
export function overridden(){const src={go:first,install(){this.go=active}};const copy={...src,install:install};copy.install();return copy.go()}
export function dynamic(flag=false){const src={go:first,x:first,install(){const key=flag?'go':'x';this[key]=active}};const copy={...src};copy.install();return copy.go()}`;
  const files = { 'typed.ts': source, 'plain.js': source };
  await assertInitialCallbackCalls(files, [
    ['direct', '4:92', '4:106', undefined, { method: 'install@3:45#0' }, '4:45'],
    ['direct', '4:114', '4:123', 'active'],
    ['saved', '5:107', '5:121', undefined, { method: 'install@4:44#0' }, '5:44'],
    ['saved', '5:129', '5:132', 'first'],
    ['alias', '6:107', '6:121', undefined, { method: 'install@5:44#0' }, '6:44'],
    ['alias', '6:145', '6:148', 'active'],
    ['recent', '7:92', '7:106', undefined, { method: 'install@6:45#0' }, '7:45'],
    ['recent', '7:130', '7:139', 'install'],
    ['prior', '8:107', '8:121', undefined, { method: 'install@7:44#0' }, '8:44'],
    ['prior', '8:129', '8:138', 'active'],
    ['uncertain', '9:113', '9:127', undefined, { method: 'install@8:58#0' }, '9:58'],
    ['uncertain', '9:135', '9:144'],
    ['source', '10:90', '10:103', undefined, { method: 'install@9:55#0' }, '10:55'],
    ['source', '10:131', '10:140'],
    ['overridden', '11:112', '11:126', 'install', 'install@10:95', '3:0'],
    ['overridden', '11:134', '11:143', 'first'],
    ['dynamic', '12:137', '12:151', undefined, { method: 'install@11:64#0' }, '12:64'],
    ['dynamic', '12:159', '12:168'],
  ]);
});

test('keeps spread reads separate from calls on either receiver', async () => {
  const source = (receiver: string) => `function first(){return 1}
function active(){return 2}
/** @this {{go: typeof first}} */
function install(${receiver}){this.go=active}
export function before(){const src={go:first,install:install};const copy={...src};src.install();const saved=copy.go;return saved()}
export function passive(){const src={go:first,install:install};src.go();const copy={...src};const saved=copy.go;return saved()}
export function guarded(flag=false){const src={go:first,install:install};if(flag)src.install();const copy={...src};const saved=copy.go;return saved()}
export function direct(flag=false){const src={go:first,install:install};if(flag)src.install();const copy={...src};return copy.go()}
export function separate(){const src={go:first,install:install};const copy={...src};copy.install();return copy.go()}`;
  const files = { 'typed.ts': source('this:{go:typeof first}'), 'plain.js': source('') };
  await assertInitialCallbackCalls(files, [
    ['before', '5:82', '5:95', 'install', 'install@4:45', '4:0'],
    ['before', '5:123', '5:130', 'first'],
    ['passive', '6:63', '6:71', 'first', 'go@5:37'],
    ['passive', '6:119', '6:126', 'first'],
    ['guarded', '7:81', '7:94', 'install', 'install@6:56', '4:0'],
    ['guarded', '7:142', '7:149'],
    ['direct', '8:80', '8:93', 'install', 'install@7:55', '4:0'],
    ['direct', '8:121', '8:130'],
    ['separate', '9:84', '9:98', 'install', undefined, '4:0'],
    ['separate', '9:106', '9:115', 'active'],
  ]);
});

test('copies the current fields of a retained alias after the source moves', async () => {
  const source = `function open(){return 1}
function save(){return 2}
function click(){return 3}
export function use(){
  let button = { click: open }
  const previous = button
  button = { click: save }
  const copy = { ...previous }
  return copy.click()
}
export function updated(){
  let button = { click: open }
  const previous = button
  button = { click: save }
  previous.click = click
  const copy = { ...previous }
  previous.click = save
  const run = copy.click
  return run()
}
export function maybe(flag=false, handler=open){
  let button = { click: open }
  const previous = button
  button = { click: save }
  if (flag) previous.click = handler
  const copy = { ...previous }
  return copy.click()
}
export function opaque(handler=open){
  let button = { get click(){ return handler } }
  const previous = button
  button = { click: save }
  const copy = { ...previous }
  return copy.click()
}
export function again(handler=open){
  let button = { click: handler }
  const previous = button
  button = { click: save }
  button = { click: click }
  const copy = { ...previous }
  return copy.click()
}
export function independent(){
  let button = { click: open }
  const previous = button
  button = { click: save }
  button.click = click
  const copy = { ...previous }
  return copy.click()
}`;
  // TypeScript keeps the initial signature at all six sites. A caller
  // can supply a different action in maybe, opaque and again.
  await assertInitialCallbackCalls({ 'buttons.ts': source, 'plain.js': source }, [
    ['use', '9:9', '9:21', 'open'],
    ['updated', '19:9', '19:14', 'click'],
    ['maybe', '27:9', '27:21'],
    ['opaque', '34:9', '34:21'],
    ['again', '42:9', '42:21'],
    ['independent', '50:9', '50:21', 'open'],
  ]);
});

test('captures a private spread property at the saved read', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function basic(){const src={go:first};const copy={...src};const saved=copy.go;return saved()}
export function grouped(){const src={go:first};const copy={...((src))};const saved=copy.go;return saved()}
export function prior(){const src={go:first};src.go=active;const copy={...src};const saved=copy.go;copy.go=spare;return saved()}
export function before(){const src={go:first};const copy={...src};const saved=copy.go;copy.go=active;return saved()}
export function after(){const src={go:first};const copy={...src};copy.go=active;const saved=copy.go;return saved()}
export function known(){const src={go:first};const copy={...src};if(true)copy.go=active;const saved=copy.go;return saved()}
export function stable(){const src={go:first,x:spare};const copy={...src};copy.x=active;const saved=copy.go;return saved()}
export function shadow(){const src={go:first};{const src={go:active};src.go=spare}const copy={...src};const saved=copy.go;return saved()}
export function uncertain(flag=false){const src={go:first};const copy={...src};if(flag)copy.go=active;const saved=copy.go;return saved()}
export function computed(flag=false){const src={go:first,x:spare};const copy={...src};copy[flag?'go':'x']=active;const saved=copy.go;return saved()}
export function escaped(flag=false){const src={go:first};const all=[src];if(flag)all[0].go=active;const copy={...src};const saved=copy.go;return saved()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['basic', '4:92', '4:99', 'first'],
    ['grouped', '5:98', '5:105', 'first'],
    ['prior', '6:120', '6:127', 'active'],
    ['before', '7:108', '7:115', 'first'],
    ['after', '8:107', '8:114', 'active'],
    ['known', '9:115', '9:122', 'active'],
    ['stable', '10:115', '10:122', 'first'],
    ['shadow', '11:129', '11:136', 'first'],
    ['uncertain', '12:129', '12:136'],
    ['computed', '13:140', '13:147'],
    ['escaped', '14:145', '14:152'],
  ]);
});

test('captures the callback stored by a taken branch at extraction time', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function chosen(){const box={go:first};if(true)box.go=active;const callback=box.go;return callback()}
export function alternate(){const box={go:first};box.go=spare;if(false){}else box.go=active;const callback=box.go;return callback()}
export function grouped(){const box={go:first};if(1)((box.go)=active);const callback=box.go;return callback()}
export function ordered(){const box={go:first,x:spare};if(true){box.x=first;box.go=active}const callback=box.go;return callback()}
export function keyed(){const box={go:first};const key='go';if(true)box[key]=active;const callback=box.go;return callback()}
export function alias(){const box={go:first};const peer=box;if(true)peer.go=active;const callback=box.go;return callback()}
export function earlier(){const box={go:first};const callback=box.go;if(true)box.go=active;return callback()}
export function untouched(){const box={go:first};if(0)box.go=active;const callback=box.go;return callback()}
export function guarded(flag=false){const box={go:first};if(flag)box.go=active;const callback=box.go;return callback()}
export function nested(flag=false){const box={go:first};if(flag){if(true)box.go=active}const callback=box.go;return callback()}
export function shadow(){const box={go:first};if(true){const box={go:spare};box.go=active}const callback=box.go;return callback()}
export function ambiguous(flag=false){const box={go:first};if(flag)box.go=active;else box.go=spare;const callback=box.go;return callback()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['chosen', '4:97', '4:107', 'active'],
    ['alternate', '5:121', '5:131', 'active'],
    ['grouped', '6:99', '6:109', 'active'],
    ['ordered', '7:119', '7:129', 'active'],
    ['keyed', '8:113', '8:123', 'active'],
    ['alias', '9:112', '9:122', 'active'],
    ['earlier', '10:98', '10:108', 'first'],
    ['untouched', '11:97', '11:107', 'first'],
    ['guarded', '12:108', '12:118', ['first', 'active']],
    ['nested', '13:116', '13:126'],
    ['shadow', '14:119', '14:129', 'first'],
    // Both branches replace first before the read. Only the two replacements can run.
    ['ambiguous', '15:128', '15:138', ['active', 'spare']],
  ]);
});

test('keeps the callback alternatives present at a saved member read', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
export function method(flag=false){
const old={reset(){return 1},side:third};
if(flag)old.reset=other;const f=old.reset;return f();}
export function pair(flag=false){
const old={reset:first,side:third};
if(flag)old.reset=other;const f=old.reset;return f();}
export function arrow(flag=false){
const old={reset:()=>1,side:third};
if(flag)old.reset=other;const f=old.reset;return f();}
export function expression(flag=false){
const old={reset:function(){return 1},side:third};
if(flag)old.reset=other;const f=old.reset;return f();}
export function distant(flag=false){
const old={reset:first,side:third};
if(flag){old.reset=other; const f=old.reset; old.reset=third;return f()};}
export function sameKey(flag=false){
const old={reset:first,side:third};
if(flag)old.reset=other;const f=old.side;return f();}
export function override(flag=false){
const old={reset:first,side:third};
if(flag)old.reset=other;let f=old.reset;f=third;return f();}
export function shadow(flag=false){
const old={reset:first,side:third};
if(flag)old.reset=other;const f=old.reset;{const f=third;return f();}}
export function indexed(flag=false){
const old={reset:first,side:third};
if(flag)old['reset']=other;const f=old['reset'];return (f)();}
function f(){return 4}`;
  await assertInitialCallbackCalls(
    { 'one.ts': source, 'two.js': source },
    [
      ['method', '6:49', '6:52', 'other', { method: 'reset@4:11#0' }, '5:11'],
      ['pair', '9:49', '9:52', ['first', 'other']],
      ['arrow', '12:49', '12:52', ['arrow.reset@10:11', 'other'], undefined, '11:17'],
      ['expression', '15:49', '15:52', ['expression.reset@13:11', 'other'], undefined, '14:17'],
      ['distant', '18:68', '18:71', 'other'],
      ['sameKey', '21:48', '21:51', 'third', undefined, '3:0'],
      ['override', '24:55', '24:58', 'third'],
      ['shadow', '27:64', '27:67', 'third', undefined, '3:0'],
      ['indexed', '30:55', '30:60', ['first', 'other']],
    ],
    [
      ['distant', '18:19', '18:24', 'other'],
      ['distant', '18:55', '18:60', 'third'],
    ],
  );
});

test('keeps only callback stores that can reach a call after a branch', async () => {
  const rows = [
    'function first(){return 1}',
    'function other(){return 2}',
    'function third(){return 3}',
  ];
  const cases = [
    ['inside', 'if(flag){old.reset=other;old.reset=third}', ['first', 'third']],
    ['separate', 'if(flag)old.reset=other;if(!flag)old.reset=third', ['other', 'third']],
    ['reversed', 'if(!flag)old.reset=other;if(flag)old.reset=third', ['other', 'third']],
    ['grouped', 'if(flag){(old.reset)=(other); (old.reset)=(third)}', ['first', 'third']],
    ['twice', 'if(flag)old.reset=other;else{old.reset=first;old.reset=third}', ['other', 'third']],
    ['different', 'if(flag){old.reset=other;old.side=third}', ['first', 'other']],
    [
      'independent',
      'const copy={reset:first};if(flag){old.reset=other;copy.reset=third}',
      ['first', 'other'],
    ],
    ['unaltered', 'if(flag)old.reset=other;if(!flag)old.side=third', ['first', 'other']],
    [
      'reverse',
      'if(flag){old.reset=other;old.reset=third}else old.reset=first',
      ['first', 'third'],
    ],
    ['three', 'if(flag){old.reset=other;old.reset=third;old.reset=first}', ['first']],
    ['retested', 'if(flag)old.reset=other;if(flag)old.reset=third', ['first', 'third']],
    ['inverted', 'if(flag)old.reset=other;flag=!flag;if(flag)old.reset=third', ['other', 'third']],
    [
      'skipped',
      'if(flag)flag=false;else old.reset=other;if(flag)old.reset=third',
      ['first', 'other'],
    ],
    ['flipped', 'if(!flag)old.reset=other;flag=!flag;if(flag)old.reset=third', ['first', 'third']],
    ['reached', 'if(flag)flag=false;else old.reset=other;if(!flag)old.reset=third', ['third']],
    ['overwritten', 'if(flag)old.reset=other;flag=true;if(flag)old.reset=third', ['third']],
    ['inner', 'if(flag){old.reset=other; if(!flag)old.reset=third}', ['first', 'other']],
    [
      'remaining',
      'if(flag)old.reset=other;if(flag){old.side=first;old.reset=third}',
      ['first', 'third'],
    ],
    ['mutated', 'if(flag){old.reset=other;flag=false;if(flag)old.reset=third}', ['first', 'other']],
    [
      'shadowed',
      'if(flag){old.reset=other;const flag=false;if(flag)old.reset=third}',
      ['first', 'other'],
    ],
    [
      'paired',
      'if(flag){old.reset=other}else{old.reset=third}if(!flag)old.reset=first',
      ['first', 'other'],
    ],
  ] as const;
  const calls: [string, string, string, readonly string[]][] = [];
  const reads: [string, string, string, string][] = [];
  const identifiers: [string, string, string][] = [];
  const definitions = new Map([
    ['first', '1:0'],
    ['other', '2:0'],
    ['third', '3:0'],
  ]);
  for (const [caller, body, targets] of cases) {
    const row = `export function ${caller}(flag=false){const old={reset:first,side:first};${body};return old.reset()}`;
    rows.push(row);
    const at = (column: number) => rows.length + ':' + column;
    const call = 'old.reset()';
    const start = row.lastIndexOf(call);
    calls.push([caller, at(start), at(start + call.length), targets]);
    // Every RHS is still a read. TypeScript locates its identifier, while
    // the graph also includes the grouping parentheses of a write.
    for (const use of row.matchAll(/\b(?:first|other|third)\b/g)) {
      const end = use.index + use[0].length;
      const declaration = definitions.get(use[0]);
      assert.ok(declaration);
      identifiers.push([at(use.index), at(end), declaration]);
      const group = row[use.index - 1] === '(' && row[end] === ')' ? 1 : 0;
      reads.push([caller, at(use.index - group), at(end + group), use[0]]);
    }
  }
  const source = rows.join('\n');
  const files = { 'one.ts': source, 'two.js': source };
  const references = await choiceSignatures(files, 'FUNCTION_VALUES');
  for (const file of Object.keys(files))
    assert.deepEqual(
      references
        .filter((site) => site.file === file)
        .map(({ start, end, target }) => [start, end, target]),
      identifiers.map(([start, end, location]) => [start, end, file + '#' + location]),
    );
  await assertInitialCallbackCalls(files, calls, reads);
});

test('uses the active ternary arm after an earlier assignment under the same guard', async () => {
  const source = `function first(){return 1}
function other(){return 2}
function third(){return 3}
export function positive(flag=false){const box={go:first};if(flag){box.go=other;box.go=flag?third:first}return box.go()}
export function negative(flag=false){const box={go:first};if(!flag){box.go=other;box.go=flag?first:third}return box.go()}`;
  await assertInitialCallbackCalls(
    { 'one.ts': source, 'two.js': source },
    [
      ['positive', '4:111', '4:119', ['first', 'third']],
      ['negative', '5:112', '5:120', ['first', 'third']],
    ],
    [
      ['positive', '4:51', '4:56', 'first'],
      ['positive', '4:74', '4:79', 'other'],
      ['positive', '4:87', '4:103', 'third'],
      ['negative', '5:51', '5:56', 'first'],
      ['negative', '5:75', '5:80', 'other'],
      ['negative', '5:88', '5:104', 'third'],
    ],
  );
});

test('uses an always-taken property write without changing an earlier read', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function taken(){const box={go:first};if(true)box.go=active;return box.go()}
export function alternate(){const box={go:first};box.go=spare;if(false){}else box.go=active;return box.go()}
export function grouped(){const box={go:first};if(true)((box.go)=active);return box.go()}
export function bracket(){const box={go:first};if(true)box['go']=active;return box.go()}
export function block(){const box={go:first,x:spare};if(true){box.x=first;box.go=active}return box.go()}
export function known(){const box={go:first};if(0)box.go=spare;else box.go=active;return box.go()}
export function alias(){const box={go:first};const peer=box;if(true)peer.go=active;return box.go()}
export function ignored(){const box={go:first};if(false)box.go=active;return box.go()}
export function shadow(){const box={go:first};if(true){const box={go:spare};box.go=active}return box.go()}
export function prior(){const box={go:first};const f=box.go;if(true)box.go=active;return f()}
export function last(flag=false){const box={go:first};if(flag)box.go=spare;if(true)box.go=active;return box.go()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['taken', '4:74', '4:82', 'active'],
    ['alternate', '5:99', '5:107', 'active'],
    ['grouped', '6:80', '6:88', 'active'],
    ['bracket', '7:79', '7:87', 'active'],
    ['block', '8:95', '8:103', 'active'],
    ['known', '9:89', '9:97', 'active'],
    ['alias', '10:90', '10:98', 'active'],
    ['ignored', '11:77', '11:85', 'first', 'go@10:37'],
    ['shadow', '12:97', '12:105', 'first', 'go@11:36'],
    ['prior', '13:89', '13:92', 'first'],
    ['last', '14:104', '14:112', 'active'],
  ]);
});

test('preserves literal write evidence independently of unrelated aliases', async () => {
  const source = `function first(){return 1}
function installed(){return 2}
export function changed(){
 const box={read:first}; const [held]=[box]; held.read=Math.random; return box.read()
}
export function unchanged(){
 const stable={keep:first}; void stable; typeof stable; !stable; return stable.keep()
}
export function exact(){
 const item={run:first,install(){this.run=installed}}; item.install(); return item.run()
}`;
  const alias = source + '\nconst unrelated=first;';
  const files = { 'typed.ts': source, 'plain.js': source, 'extra.js': alias, 'alias.ts': alias };
  const expected: string[] = [];
  for (const file of Object.keys(files)) {
    const fn = 'Function:' + file + ':';
    expected.push(
      fn + 'unchanged -> Property:' + file + ':unchanged.keep@6:15',
      fn + 'unchanged -> ' + fn + 'first',
      fn + 'exact -> Method:' + file + ':exact.install@9:23#0',
      fn + 'exact -> ' + fn + 'installed',
    );
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const file of Object.keys(files))
      assert.ok(graph.getNode('Function:' + file + ':changed'));
  });
});

test('preserves the stored callback across an unreachable member assignment', async () => {
  const source = `function first(){return 1}
function active(){return 2}
function spare(){return 3}
export function off(){const box={go:first};box.go=active;const copy={...box};if(false)copy.go=spare;return copy.go()}
export function on(){const box={go:first};box.go=active;const copy={...box};if(true)copy.go=spare;return copy.go()}
export function zero(){const box={go:first};const copy={...box};if(0)copy.go=spare;return copy.go()}
export function block(){const box={go:first};const copy={...box};if(false){copy.go=spare}return copy.go()}
export function grouped(){const box={go:first};const copy={...box};if(false)((copy.go)=spare);return copy.go()}
export function bracket(){const box={go:first};const copy={...box};if(false)copy['go']=spare;return copy.go()}
export function later(){const box={go:first};const copy={...box};copy.go=active;if(false)copy.go=spare;return copy.go()}
export function saved(){const box={go:first};box.go=active;const copy={...box};if(false)copy.go=spare;const f=copy.go;return f()}
export function plain(){const box={go:first};if(false)box.go=spare;return box.go()}`;
  await assertInitialCallbackCalls({ 'typed.ts': source, 'plain.js': source }, [
    ['off', '4:107', '4:116', 'active'],
    ['on', '5:105', '5:114', 'spare'],
    ['zero', '6:90', '6:99', 'first'],
    ['block', '7:96', '7:105', 'first'],
    ['grouped', '8:101', '8:110', 'first'],
    ['bracket', '9:100', '9:109', 'first'],
    ['later', '10:110', '10:119', 'active'],
    ['saved', '11:125', '11:128', 'active'],
    ['plain', '12:74', '12:82', 'first', 'go@11:35'],
  ]);
});

test('keeps direct calls on the original after data spreads', async () => {
  const source = `function first(){return 1}
function second(){return 2}
export function before(){
 const obj={go:first}; obj.go=second; const clone={...obj}; return obj.go()
}
export function after(){
 const obj={go:first}; const clone={...obj}; obj.go=second; return obj.go()
}
export function independent(){
 const obj={go:first}; const a={...obj},b={...obj}; a.go=second; return obj.go()
}
export function selected(flag=false){
 const obj={go:first}; const peer={go:second}; const clone={...(flag?obj:peer)}; clone.go=second; return obj.go()
}`;
  const expected: string[] = [];
  for (const file of ['typed.ts', 'plain.js']) {
    const fn = 'Function:' + file + ':';
    expected.push(
      fn + 'before -> ' + fn + 'second',
      fn + 'after -> ' + fn + 'second',
      fn + 'independent -> ' + fn + 'first',
      fn + 'selected -> ' + fn + 'first',
      fn + 'independent -> Property:' + file + ':independent.go@9:12',
      fn + 'selected -> Property:' + file + ':selected.go@12:12',
    );
  }
  await assertCachedCalls({ 'typed.ts': source, 'plain.js': source }, expected, ({ graph }) => {
    const reads = [...graph.iterRelationshipsByType('USES')].filter(
      (edge) => edge.reason === 'scope-resolution: value-ref' && edge.targetId.endsWith(':first'),
    );
    assert.equal(reads.length, 8);
  });
});

test('retains private callback owners across conditional receiver choices', async () => {
  const source = `function first(){return 1}
function second(){return 2}
function third(){return 3}
const flag=Math.random()>0
const left={read:first},right={read:third}; const choice=flag?left:right
export function readLeft(){return left.read()}
export function readRight(){return right.read()}
export function readChoice(){return choice.read()}
const source={go:first};const other={go:third};const selected=flag?source:other;selected.go=second
export function written(){return selected.go()}
export function maybe(){return source.go()}
export function local(){
 const a={get:first};const b={get:third};const item=flag?a:b; a.get=second
 return a.get()+b.get()
}
const a={fixed:first},b={fixed:first,other:second}; const same=flag?a:b
export function sameCallback(){return same.fixed()}
const repeated={again:third};const repeat=flag?repeated:repeated
export function sameReceiver(){return repeat.again()}
const base={group:first};const grouped=flag?((base)):\\u0062ase
export function sameGrouped(){return grouped.group()}`;
  const decoy = `function foreign(){return 0}
export const exposed={read:foreign,go:foreign,get:foreign,fixed:foreign,again:foreign,group:foreign}`;
  const expected: string[] = [];
  for (const file of ['typed.ts', 'plain.js']) {
    const fn = 'Function:' + file + ':';
    const prop = 'Property:' + file + ':';
    expected.push(
      fn + 'readLeft -> ' + prop + 'left.read',
      fn + 'readLeft -> ' + fn + 'first',
      fn + 'readRight -> ' + prop + 'right.read',
      fn + 'readRight -> ' + fn + 'third',
      fn + 'written -> ' + fn + 'second',
      fn + 'maybe -> ' + prop + 'source.go',
      fn + 'local -> ' + fn + 'second',
      fn + 'local -> ' + fn + 'third',
      fn + 'local -> ' + prop + 'local.get@12:30',
      fn + 'sameCallback -> ' + fn + 'first',
      fn + 'sameReceiver -> ' + fn + 'third',
      fn + 'sameGrouped -> ' + fn + 'first',
    );
  }
  await assertCachedCalls(
    {
      'typed.ts': source.replace('((base))', '((base as typeof base)!)'),
      'plain.js': source,
      'decoy.ts': decoy,
      'extra.js': decoy,
    },
    expected,
    ({ graph }) => {
      for (const file of ['typed.ts', 'plain.js'])
        assert.ok(graph.getNode('Function:' + file + ':readChoice'));
    },
  );
});

async function choiceSignatures(
  files: Record<string, string>,
  relation: 'CALLS' | 'FUNCTION_VALUES' = 'CALLS',
) {
  const root = await mkdtemp(join(tmpdir(), 'gitnexus-conditional-receiver-'));
  try {
    const compilerOptions = {
      allowJs: true,
      checkJs: true,
      strict: true,
      noEmit: true,
      target: 'ESNext',
      module: 'Preserve',
      types: [],
    };
    writeFixtureRepo(root, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
    return compilerReport(root)[relation].sites;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('uses the private arm without borrowing a matching function for its opaque peer', async () => {
  const source = `function first(){return 1}
function third(){return 3}
const flag=Math.random()>0
const local={read:first}
const result=Object.assign({read:third})
const selected=flag?local:result
export function certain(){return local.read()}
export function opaque(){return result.read()}
export function either(){return selected.read()}
class Client{load(){return 4}}
const object={load:first}
const client=new Client()
const other=flag?client:object
export function known(){return client.load()}
export function privateMember(){return object.load()}
export function maybe(){return other.load()}
export function shadow(){const result={read:third};return result.read()}
const registered={find:first}
const inline={find(){return 5}}
const union=flag?registered:inline
export function actual(){return inline.find()}
export function ambiguous(){return union.find()}`;
  const decoy = `function foreign(){return 0}
export const exposed={read:foreign,load:foreign,find:foreign}`;
  const files = { 'typed.ts': source, 'plain.js': source, 'lib.ts': decoy, 'extra.js': decoy };
  const sites = await choiceSignatures(files);
  const expected: string[] = [];
  for (const file of ['typed.ts', 'plain.js']) {
    const fn = 'Function:' + file + ':';
    const prop = 'Property:' + file + ':';
    const method = 'Method:' + file + ':';
    // A single-argument Object.assign returns any in this project.
    // Neither call on that result has a compiler declaration.
    assert.deepEqual(
      sites.filter((site) => site.file === file).map((site) => site.start),
      ['7:33', '12:13', '14:31', '15:39', '16:31', '17:58', '21:32', '22:35'],
    );
    expected.push(
      'File:' + file + ' -> Class:' + file + ':Client',
      fn + 'certain -> ' + prop + 'local.read',
      fn + 'certain -> ' + fn + 'first',
      fn + 'privateMember -> ' + prop + 'object.load',
      fn + 'privateMember -> ' + fn + 'first',
      fn + 'known -> ' + method + 'Client.load#0',
      fn + 'actual -> ' + method + 'inline.find#0',
      fn + 'shadow -> ' + prop + 'shadow.read@16:39',
      fn + 'shadow -> ' + fn + 'third',
    );
  }
  await assertCachedCalls(files, expected);
});

test('invalidates both possible receivers of an installed writer', async () => {
  const source = `function first(){return 1}
function second(){return 2}
const flag=Math.random()>0
function writer(this:{mut: typeof first}){this.mut=second}
const a={mut:first,set:writer},b={mut:first,set:writer};
const selected=flag?a:b;
a.mut();selected.mut();selected.set();
export function changed(){return a.mut()}
export function itself(){return selected.mut()}
export function localWriter(){
 const a={mut:first,set:writer},b={mut:first,set:writer};
 const selected=flag?a:b;
 selected.set();
 return a.mut()+selected.mut()
}
export function untouched(){
 const a={mut:first,set:writer},b={mut:first,set:writer};
 const selected=flag?a:b;
 return selected.mut()
}`;
  const decoy = `function other(){return 4}
export const decoy={mut:other,set:other}`;
  const files = {
    'typed.ts': source,
    'plain.js': source.replace(
      'function writer(this:{mut: typeof first})',
      '/** @this {{mut:typeof first}} */\nfunction writer()',
    ),
    'lib.ts': decoy,
    'extra.js': decoy,
  };
  // The property type still names first after the write. The implementation
  // can now differ, even though earlier and independent calls still target it.
  const sites = await choiceSignatures(files);
  const expected: string[] = [];
  for (const file of ['typed.ts', 'plain.js']) {
    const fn = 'Function:' + file + ':';
    const top = 'File:' + file + ' -> ';
    const prop = 'Property:' + file + ':a.mut';
    const writer = file === 'typed.ts' ? 4 : 5;
    assert.deepEqual(
      sites.filter((site) => site.file === file).map((site) => site.target),
      [1, 1, writer, 1, 1, writer, 1, 1, 1].map((line) => file + '#' + line + ':0'),
    );
    expected.push(
      top + prop,
      top + fn + 'first',
      top + fn + 'first',
      top + fn + 'writer',
      fn + 'changed -> ' + prop,
      fn + 'localWriter -> ' + fn + 'writer',
      fn + 'untouched -> ' + fn + 'first',
    );
  }
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const edge of graph.iterRelationshipsByType('CALLS')) {
      if (!edge.targetId.startsWith('Function:')) continue;
      const at = relationshipSite('CALLS', edge, graph.getNode(edge.sourceId)?.properties.filePath);
      assert.ok(at, edge.id);
      const site = sites.find(
        (s) => s.file === at.file && s.start === at.start && s.end === at.end,
      );
      assert.equal(site?.target, graphDeclaration(graph.getNode(edge.targetId)), edge.id);
    }
  });
});

test('keeps an earlier invocation of a hoisted reader unless replacement is consecutive', async () => {
  const source = `function first(){return 1}
function second(){return 2}
function third(){return 3}
const flag=Math.random()>0
const a={read:first};const b={read:third};const chosen=flag?a:b;a.read=second
export function after(){return a.read()}
const c={view:first};const d={view:third};const result=flag?c:d;result.view=second;c.view=third
export function explicit(){return c.view()}
const e={see:first};const f={see:third};const selected=(during(),flag)?e:f;e.see=second
export function during(){return e.see()}
const g={peek:first};const h={peek:third};const saved=flag?g:h;seen();g.peek=second
export function seen(){return g.peek()}`;
  const decoy = `function other(){return 0}
export const decoy={read:other,view:other,see:other,peek:other}`;
  await assertCachedCalls(
    { 'typed.ts': source, 'plain.js': source, 'lib.ts': decoy, 'extra.js': decoy },
    ['typed.ts', 'plain.js'].flatMap((file) => {
      const fn = 'Function:' + file + ':';
      const top = 'File:' + file + ' -> ' + fn;
      return [
        top + 'during',
        top + 'seen',
        fn + 'after -> ' + fn + 'second',
        fn + 'explicit -> ' + fn + 'third',
        fn + 'during -> ' + fn + 'first',
        fn + 'during -> ' + fn + 'second',
        fn + 'seen -> ' + fn + 'first',
        fn + 'seen -> ' + fn + 'second',
      ];
    }),
    ({ graph }) => {
      const starts = new Map([
        ['after', '6:31'],
        ['explicit', '8:34'],
        ['during', '10:32'],
        ['seen', '12:30'],
      ]);
      for (const edge of graph.iterRelationshipsByType('CALLS')) {
        if (!edge.sourceId.startsWith('Function:')) continue;
        const caller = graph.getNode(edge.sourceId);
        assert.ok(caller);
        const at = relationshipSite('CALLS', edge, caller.properties.filePath);
        assert.ok(at, edge.id);
        assert.equal(at.start, starts.get(caller.properties.name), edge.id);
      }
    },
  );
});

test('keeps grouped and nullable inline methods separate from accessors', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export function access(x: { get read(): () => number; keep(): number }) { return x.read() + x.keep(); }
export function nullable(x: { get read(): () => number } | null) { return x?.read(); }
export function literal(x: { get(): number }) { return x.get(); }
export function left(x: { read(): number } | null | undefined) { return x?.read(); }
export function right(x: null | undefined | { read(): number }) { return x?.read(); }
export function grouped(x: ({ read(): number })) { return x.read(); }
class Other { read() { return 1; } }
export function wrapped() { let x = ({ read() { return 0; } }); x = new Other(); return x.read(); }
export function uncertain(x: { read(): number } | Other | undefined) { return x?.read(); }`,
    },
    [
      'Function:app.ts:access -> Method:app.ts:access.keep@0:54#0',
      'Function:app.ts:literal -> Method:app.ts:literal.get@2:29#0',
      'Function:app.ts:left -> Method:app.ts:left.read@3:26#0',
      'Function:app.ts:right -> Method:app.ts:right.read@4:46#0',
      'Function:app.ts:grouped -> Method:app.ts:grouped.read@5:30#0',
      'Function:app.ts:wrapped -> Class:app.ts:Other',
      'Function:app.ts:wrapped -> Method:app.ts:wrapped.read@7:39#0',
    ],
  );
});

test('resolves a field-only return without calling a returned getter as a method', async () => {
  await assertCachedCalls(
    {
      'api.ts': `class Child { read() { return 1; } }
export function make(): { child: Child } { throw 0; }
export class API { make(): { get read(): () => number } { throw 0; } }`,
      'app.ts': `import { API, make } from './api.js';
class Child { read() { return 2; } }
export function stored() { const x = make(); return x.child.read(); }
export function access(api: API) { return api.make().read(); }`,
    },
    [
      'Function:app.ts:stored -> Function:api.ts:make',
      'Function:app.ts:stored -> Method:api.ts:Child.read#0',
      'Function:app.ts:access -> Method:api.ts:API.make#0',
    ],
  );
});
