import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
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
