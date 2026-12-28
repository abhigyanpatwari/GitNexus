import { bundledParseWorker } from '../bundled-worker.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SyntaxNode } from 'tree-sitter';
import { compareCodeUnits } from '../compare.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitTsScopeCaptures } from '../../../dist/core/ingestion/languages/typescript/captures.js';
import { createKnowledgeGraph } from '../../../dist/core/graph/graph.js';
import { createSemanticModel } from '../../../dist/core/ingestion/model/semantic-model.js';
import { javascriptScopeResolver } from '../../../dist/core/ingestion/languages/javascript/scope-resolver.js';
import { typescriptScopeResolver } from '../../../dist/core/ingestion/languages/typescript/scope-resolver.js';
import { isCommonJsExportAssignment } from '../../../dist/core/ingestion/languages/typescript/cjs-export-receiver.js';
import { runScopeResolution } from '../../../dist/core/ingestion/scope-resolution/pipeline/run.js';
import { createWorkerPool } from '../../../dist/core/ingestion/workers/worker-pool.js';

function synthesizedCaptureFingerprint() {
  const root = fileURLToPath(new URL('../../../test/fixtures/lang-resolution/', import.meta.url));
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.startsWith('typescript-') && /\.tsx?$/.test(file))
    .map((file) => file.split(path.sep).join('/'))
    .sort(compareCodeUnits);
  const tags = [
    '@reference.inherits',
    '@type-binding.destructured',
    '@type-binding.map-tuple-entry',
    '@type-binding.instanceof-narrow',
  ];
  assert.ok(files.length);
  const hash = createHash('sha256');
  for (const file of files) {
    const absolute = path.join(root, file);
    const captures = emitTsScopeCaptures(readFileSync(absolute, 'utf8'), file).filter((capture) =>
      tags.some((tag) => capture[tag]),
    );
    // Preserve match order: equal-strength bindings can depend on arrival order.
    hash.update(JSON.stringify([file, captures])).update('\n');
  }
  return hash.digest('hex');
}

test('the ordered captures retain the namespace on the four qualified heritage references', () => {
  assert.equal(
    synthesizedCaptureFingerprint(),
    'b1b7ae1bb8a13590d69de3fee44b02d28feacba1332e1f1378f5951b79a2bd7b',
  );
});

// Reverse the declaration order so that positional matching gets the wrong owners.
const owners = Array.from({ length: 32 }, (_, i) => `Owner${i}`);
function checkRunOwners(body, resolver = typescriptScopeResolver) {
  const classes = owners.map((name, i) => `class ${name} { readonly tag = 'key${i}'; run() {} }`);
  const actual = [];
  runScopeResolution(
    {
      graph: createKnowledgeGraph(),
      model: createSemanticModel(),
      files: [{ path: 'owners.ts', content: [...classes.reverse(), body].join('\n') }],
      onResolved({ parsedFiles: [file], indexes, referenceBindings }) {
        const calls = file.referenceSites
          .filter((site) => site.kind === 'call' && site.name === 'run')
          .sort((a, b) => a.atRange.startLine - b.atRange.startLine);
        for (const site of calls) {
          const binding = referenceBindings.get(site);
          assert.equal(binding.status, 'resolved');
          assert.equal(binding.targetDefIds.length, 1);
          const method = indexes.defs.get(binding.targetDefIds[0]);
          assert.equal(method.type, 'Method');
          actual.push(indexes.defs.get(method.ownerId).qualifiedName);
        }
      },
    },
    resolver,
  );
  assert.deepEqual(actual, owners);
}

test('generic calls read inline property names a bounded number of times per field', (t) => {
  const lookup = t.mock.method(SyntaxNode.prototype, 'childForFieldName');
  const fields = owners.map((name, i) => `p${i}: ${name};`).reverse();
  const calls = owners.map((_, i) => `const v${i} = save(row.p${i}); v${i}.run();`);
  checkRunOwners(`function save<T>(x: T) { return x; }
    export function consume(row: { ${fields.join(' ')} }) { ${calls.join('\n')} }`);
  const reads = lookup.mock.calls.filter(
    ({ this: node, arguments: [key] }) => key === 'name' && node.type === 'property_signature',
  ).length;
  assert.ok(reads > 0 && reads <= 2 * owners.length, `${reads} field name reads`);
});

test('positive switch cases share the union alias discriminant index', () => {
  let reads = 0;
  const branches = owners.map((_, i) => `case 'key${i}': row.run(); break;`);
  checkRunOwners(
    `type All = ${owners.toReversed().join(' | ')};
     export function consume(row: All) { switch (row.tag) { ${branches.join('\n')} } }`,
    {
      ...typescriptScopeResolver,
      populateImportNamespaces(files, indexes) {
        const guards = files[0].captureSideChannel.receiverGuards;
        guards.tags = new Proxy(guards.tags, {
          get(tags, key) {
            reads++;
            return tags[key];
          },
        });
        typescriptScopeResolver.populateImportNamespaces(files, indexes);
      },
    },
  );
  assert.ok(reads > 0 && reads <= 2 * owners.length, `${reads} discriminant reads`);
});

const cases = [
  {
    path: 'common.js',
    content: 'module.exports.value = 1;',
    resolver: javascriptScopeResolver,
    expected: true,
  },
  {
    path: 'esm.js',
    content: 'export {}; module.exports.value = 1;',
    resolver: javascriptScopeResolver,
    expected: false,
  },
  {
    path: 'common.ts',
    content: 'module.exports.value = 1;',
    resolver: typescriptScopeResolver,
    expected: true,
    scriptUnlessConfigured: true,
  },
  {
    path: 'esm.ts',
    content: 'export {}; module.exports.value = 1;',
    resolver: typescriptScopeResolver,
    expected: false,
  },
];

test('CommonJS export writes agree between main-thread and worker parsing', async () => {
  const pool = createWorkerPool(bundledParseWorker, 1);
  try {
    const output = await pool.dispatch(cases.map(({ path, content }) => ({ path, content })));
    const files = output.flatMap((result) => result.parsedFiles);
    assert.equal(files.length, cases.length);
    const workerFiles = new Map(files.map((file) => [file.filePath, file]));
    for (const { path, content, resolver, expected, scriptUnlessConfigured } of cases) {
      for (const worker of [false, true]) {
        let observed = false;
        runScopeResolution(
          {
            graph: createKnowledgeGraph(),
            model: createSemanticModel(),
            files: [{ path, content }],
            ...(worker ? { preExtractedParsedFiles: workerFiles } : {}),
            onResolved({ parsedFiles, indexes }) {
              assert.equal(parsedFiles.length, 1);
              const [parsed] = parsedFiles;
              const writes = parsed.referenceSites.filter(
                (site) => site.kind === 'write' && site.name === 'value',
              );
              assert.equal(writes.length, 1, path);
              const channel = parsed.captureSideChannel;
              if (scriptUnlessConfigured) {
                assert.equal(channel.kind, 'typescript-declarations', path);
                assert.equal(channel.scriptUnlessConfigured, true, path);
                assert.equal(channel.commonJs, expected, path);
              } else {
                assert.equal(channel, expected, path);
              }
              assert.equal(isCommonJsExportAssignment(writes[0], indexes, parsed), expected, path);
              observed = true;
            },
          },
          resolver,
        );
        assert.ok(observed, path);
      }
    }
  } finally {
    await pool.terminate();
  }
});

const classImports = [
  {
    ext: 'ts',
    resolver: typescriptScopeResolver,
    original: `export class R { read() { return 1; } }
export class Owner { static make(): R { throw 1; } }`,
    changed: `export class D { read() { return 2; } }
export class Other { static make(): D { throw 1; } }
export const Owner: any = {};`,
  },
  {
    ext: 'js',
    resolver: javascriptScopeResolver,
    original: `export class R { read() { return 1; } }
export class Owner { /** @returns {R} */ static make() { throw 1; } }`,
    changed: `export class D { read() { return 2; } }
export class Other { /** @returns {D} */ static make() { throw 1; } }
/** @type {any} */ export const Owner = {};`,
  },
];

async function replayClassCalls(pool, { ext, resolver }, caller) {
  const output = await pool.dispatch([caller]);
  const [file] = output.flatMap((result) => result.parsedFiles);
  assert.equal(file.filePath, caller.path);
  const cached = new Map([[caller.path, file]]);
  function resolve(content, preExtractedParsedFiles) {
    const calls = [];
    runScopeResolution(
      {
        graph: createKnowledgeGraph(),
        model: createSemanticModel(),
        files: [{ path: 'lib.' + ext, content }, caller],
        preExtractedParsedFiles,
        onResolved({ indexes, referenceBindings }) {
          for (const [site, binding] of referenceBindings) {
            if (site.kind !== 'call') continue;
            const targets = binding.targetDefIds.map((id) => indexes.defs.get(id)?.qualifiedName);
            calls.push([site.atRange.startLine, site.name, binding.status, ...targets].join(':'));
          }
        },
      },
      resolver,
    );
    return calls.sort(compareCodeUnits);
  }
  return { resolve, cached };
}

test('checks arguments before following a named static factory without a method table', async (t) => {
  const pool = createWorkerPool(bundledParseWorker, 1);
  t.after(() => pool.terminate());
  const library = `export class Item { read() {} }
export class Owner { static make(key: string): Item { throw 1; } }
export class Decoy { static make(key: number): Decoy { throw 2; } read() {} }`;
  const caller = {
    path: 'app.ts',
    content: `import { Owner as Factory } from './lib.js';
export function direct() { return Factory.make('a').read(); }
export function saved() { const x = Factory.make('b'); return x.read(); }
export function wrong() { return Factory.make(1).read(); }
export function missing() { return Factory.make().read(); }`,
  };
  const { resolve, cached } = await replayClassCalls(
    pool,
    { ext: 'ts', resolver: typescriptScopeResolver },
    caller,
  );
  const expected = [
    '2:make:resolved:Owner.make',
    '2:read:resolved:Item.read',
    '3:make:resolved:Owner.make',
    '3:read:resolved:Item.read',
    '4:make:blocked:Owner.make',
    '4:read:unresolved',
    '5:make:blocked:Owner.make',
    '5:read:unresolved',
  ];
  assert.deepEqual(resolve(library), expected);
  assert.deepEqual(resolve(library, cached), expected);
});

test('refreshes static class targets when a cached namespace import changes owner', async (t) => {
  const pool = createWorkerPool(bundledParseWorker, 1);
  t.after(() => pool.terminate());
  const local = '5:keep:resolved:keep';
  const known = [2, 3].flatMap((line) => [
    line + ':make:resolved:Owner.make',
    line + ':read:resolved:R.read',
  ]);
  const unknown = [2, 3].flatMap((line) => [line + ':make:unresolved', line + ':read:unresolved']);
  // The changed class keeps the same declaration range. A stale ID selects Other.make.
  for (const fixture of classImports) {
    const { ext, original, changed } = fixture;
    const caller = {
      path: 'app.' + ext,
      content: `import * as api from './lib.js';
export function direct() { return api.Owner.make().read(); }
export function saved() { const x = api.Owner.make(); return x.read(); }
const payload = { keep() {} };
export function local() { payload.keep(); }`,
    };
    const { resolve, cached } = await replayClassCalls(pool, fixture, caller);
    assert.deepEqual(resolve(original, cached), [...known, local], ext);
    assert.deepEqual(resolve(changed), [...unknown, local], ext);
    assert.deepEqual(resolve(changed, cached), [...unknown, local], ext);
    assert.deepEqual(resolve(original, cached), [...known, local], ext);
  }
});

test('refreshes named class imports after a static replacement is removed', async (t) => {
  const pool = createWorkerPool(bundledParseWorker, 1);
  t.after(() => pool.terminate());
  for (const fixture of classImports) {
    const { ext, original } = fixture;
    const caller = {
      path: 'app.' + ext,
      content: `import { Owner } from './lib.js';
export function direct() { return Owner.make().read(); }
export function saved() { const x = Owner.make(); return x.read(); }
const payload = { keep() {} };
export function local() { payload.keep(); }`,
    };
    const { resolve, cached } = await replayClassCalls(pool, fixture, caller);
    const replaced = original.slice(0, -1) + 'static { this.make = () => { throw 2; }; } }';
    const blocked = [2, 3].flatMap((line) => [line + ':make:blocked', line + ':read:unresolved']);
    blocked.push('5:keep:resolved:keep');
    const fresh = resolve(original);
    assert.deepEqual(
      fresh.filter((call) => call.includes(':read:')),
      ['2:read:resolved:R.read', '3:read:resolved:R.read'],
      ext,
    );
    assert.deepEqual(resolve(replaced), blocked, ext);
    assert.deepEqual(resolve(replaced, cached), blocked, ext);
    assert.deepEqual(resolve(original, cached), fresh, ext);
    assert.deepEqual(resolve(replaced, cached), blocked, ext);
  }
});

test('refreshes typed member assignments when reusing a cached caller', async (t) => {
  const pool = createWorkerPool(bundledParseWorker, 1);
  t.after(() => pool.terminate());
  const original = `export class Item { save() {} }
export class Store {
  optional?: (key: string) => Item[] = () => [];
  plain: (key: string) => Item[] = () => [];
}
export function named(key: string): Item[] { return []; }`;
  const caller = {
    path: 'app.ts',
    content: `import { Store, named } from './lib.js';
export function method(s: Store) { s.optional = s.plain; return s.optional('a')[0].save(); }
export function direct(s: Store) { s.optional = named; return s.optional('a')[0].save(); }
export function choice(s: Store, flag: boolean) { s.optional = flag ? s.plain : named; return s.optional('a'); }`,
  };
  const { resolve, cached } = await replayClassCalls(
    pool,
    { ext: 'ts', resolver: typescriptScopeResolver },
    caller,
  );
  const expected = (type) => [
    '2:optional:resolved:Store.plain',
    '2:save:resolved:' + type + '.save',
    '3:optional:resolved:named',
    '3:save:resolved:' + type + '.save',
    '4:optional:blocked:Store.optional',
  ];
  const changed = original.replaceAll('Item', 'Other');
  assert.deepEqual(resolve(original, cached), expected('Item'));
  assert.deepEqual(resolve(changed), expected('Other'));
  assert.deepEqual(resolve(changed, cached), expected('Other'));
  assert.deepEqual(resolve(original, cached), expected('Item'));
});
