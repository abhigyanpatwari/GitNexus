import { describe, expect, it } from 'vitest';
import createApp, { Router } from 'express';
import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import JavaScript from 'tree-sitter-javascript';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';
import { typescriptScopeResolver } from '../../src/core/ingestion/languages/typescript/scope-resolver.js';
import {
  typescriptProvider,
  javascriptProvider,
} from '../../src/core/ingestion/languages/typescript.js';
import { extractParsedFile } from '../../src/core/ingestion/scope-extractor-bridge.js';
import {
  expressFiveRejects,
  extractFrameworkRouteFacts,
} from '../../src/core/ingestion/languages/typescript/framework-constant-paths.js';
import { resolveFrameworkRouteFacts } from '../../src/core/ingestion/route-extractors/framework-route-resolver.js';
import { loadNodeWorkspacePackages } from '../../src/core/ingestion/languages/typescript/workspace-packages.js';
import {
  declaresExpressFour,
  rangeIsExpressFour,
} from '../../src/core/ingestion/languages/typescript/express-route-version.js';
import { compareCodeUnits } from '../../src/lib/utils.js';
import { composeFrameworkRoutePaths } from '../../src/core/ingestion/route-extractors/framework-route-paths.js';
import type {
  FrameworkModuleClassifier,
  FrameworkRouteFacts,
} from '../../src/core/ingestion/route-extractors/framework-route-types.js';
import { frameworkModuleClassifier } from '../../src/core/ingestion/languages/typescript/framework-module-classifier.js';

const CRLF = String.fromCharCode(13, 10);
const LF = String.fromCharCode(10);

function facts(source: string, filePath = 'server.ts') {
  const parser = new Parser();
  parser.setLanguage(
    filePath.endsWith('.js')
      ? JavaScript
      : filePath.endsWith('.tsx')
        ? TypeScript.tsx
        : TypeScript.typescript,
  );
  const tree = parser.parse(source);
  const parsed = extractParsedFile(
    filePath.endsWith('.js') ? javascriptProvider : typescriptProvider,
    source,
    filePath,
    undefined,
    tree,
  );
  expect(parsed).toBeDefined();
  return extractFrameworkRouteFacts(tree, parsed!);
}
function resolve(
  sources: Record<string, string>,
  modules: FrameworkModuleClassifier = frameworkModuleClassifier(() => undefined),
) {
  const files = Object.entries(sources).map(([file, source]) => facts(source, file));
  const output = resolveFrameworkRouteFacts(
    files,
    (from, specifier) => {
      const base = path.posix.join(path.posix.dirname(from), specifier);
      return Object.keys(sources).filter(
        (file) =>
          file === base ||
          file === `${base}.ts` ||
          file === `${base}.js` ||
          file === `${base}/index.ts`,
      );
    },
    undefined,
    undefined,
    modules,
  );
  return output;
}
const routes = (source: string) =>
  resolve({ 'server.ts': source }).registrations.map((registration) => registration.route);
const urls = (source: string) =>
  routes(source).map((route) => `${route.httpMethod} ${route.routePath}`);

describe('framework receiver provenance', () => {
  it('accepts imported Express allocations and stable aliases, not receiver names', () => {
    expect(
      urls(`
      import web from 'express';
      const service = web(); const stable = service;
      stable.get('/real', handler);
      const storage = new Map(); storage.get('/not-http', 'fallback');
      app.post('/undeclared', handler); router.get('/undeclared-router', handler);
    `),
    ).toEqual(['GET /real']);
  });

  it.each([
    `import { Router as Build } from 'express'; const r = Build();`,
    `import * as web from 'express'; const r = web.Router();`,
    `const web = require('express'); const r = web.Router();`,
    `const { Router: Build } = require('express'); const r = Build();`,
    `const Build = require('express').Router; const r = new Build();`,
    `const r = require('express')();`,
    `const r = require('express').Router();`,
  ])('recognizes factory provenance: %s', (setup) => {
    expect(urls(`${setup} r.get('/ok', handler);`)).toEqual(['GET /ok']);
  });

  it('preserves builders, chains, all, handler evidence, and argument comments', () => {
    const result = routes(`import express from 'express';
const router = express.Router();
router.route('/bare');
router.get('/setting');
router.use('/middleware', middleware);
router.route('/chain').get(/* comment */ handler).post(other);
const builder = router.route('/assigned');
const alias = builder;
alias.all(handler);
builder.delete(/* no handler */);
router.get('/direct', middleware, handler).put('/continued', other);
function handler() {} function other() {}`);
    expect(result.map((route) => `${route.httpMethod} ${route.routePath}`)).toEqual([
      'POST /chain',
      'GET /chain',
      '* /assigned',
      'PUT /continued',
      'GET /direct',
    ]);
    expect(result.find((route) => route.routePath === '/assigned')).toMatchObject({
      filePath: 'server.ts',
      lineNumber: 8,
      handlerName: 'handler',
      decoratorName: 'express.all',
    });
  });

  it.each([13, 24])(
    'resolves all %i fluent registrations without exhausting the work budget',
    (count) => {
      const paths = Array.from({ length: count }, (_, index) => `/route-${index}`);
      const chain = paths.map((route) => `.get('${route}', () => {})`).join('');
      const extracted = facts(`import express from 'express'; const app = express(); app${chain};`);
      expect(extracted.calls).toHaveLength(count);
      const resolved = resolveFrameworkRouteFacts([extracted], () => []);
      expect(resolved.registrations.map(({ route }) => route.routePath).sort()).toEqual(
        [...paths].sort(),
      );
    },
  );

  it('withholds handler evidence for mutated callable bindings', () => {
    const result = routes(`import express from 'express'; const app = express();
      let handler = () => {}; handler = replacement; app.get('/real', handler);`);
    expect(result).toHaveLength(1);
    expect(result[0].handlerName).toBeUndefined();
  });

  it('respects parameter, block, catch, destructuring, and require shadows', () => {
    expect(
      urls(`
      import express from 'express'; const router = express.Router();
      function f(router) { router.get('/parameter', handler); }
      { const router = storage; router.get('/block', handler); }
      try {} catch(router) { router.get('/catch', handler); }
      function nested({ router }) { router.get('/destructured', handler); }
      function wrong(require) { const r = require('express').Router(); r.get('/require', handler); }
      router.get('/real', handler);
    `),
    ).toEqual(['GET /real']);
  });

  it.each([
    `import type express from 'express'; const r = express();`,
    `import { type Router } from 'express'; const r = Router();`,
    `import type * as express from 'express'; const r = express.Router();`,
    `import express from 'express'; let r = express.Router(); r = storage;`,
    `import express from 'express'; let r = express.Router(); function mutate() { r = storage; }`,
    `import express from 'express'; let r = express.Router(); ({ r } = storage);`,
    `import express from 'express'; const r = express.Router(); const alias = r; alias.get = other;`,
    `import express from 'express'; express.Router = custom; const r = express.Router();`,
    `import express, { Router } from 'express'; Router.custom = other; const r = express.Router();`,
    `import express from 'express'; const r = express.Router(); delete r.get;`,
    `import express from 'express'; let r = express.Router(); for (r of replacements) {}`,
  ])('declines erased or conflicting provenance: %s', (setup) => {
    expect(urls(`${setup} r.get('/unsafe', handler);`)).toEqual([]);
  });

  it('folds route paths written through the same file’s module constants', () => {
    expect(
      urls(`
      import express from 'express'; const app = express();
      export const USERS = '/api/users';
      const BASE = '/api/v1';
      const PATHS = { ORDERS: '/api/orders', ADMIN: { AUDIT: '/api/admin/audit' } } as const;
      const NESTED = BASE + '/nested';
      app.get(USERS, handler);
      app.post(BASE + '/items', handler);
      app.put(\`\${BASE}/items/:id\`, handler);
      app.delete(PATHS.ORDERS, handler);
      app.get(PATHS.ADMIN.AUDIT, handler);
      app.patch(NESTED, handler);
      // Leaf reads and type-only queries do not let the table escape.
      logger.info(PATHS.ORDERS, PATHS.ADMIN.AUDIT);
      export type Path = (typeof PATHS)[keyof typeof PATHS];
    `).sort(),
    ).toEqual([
      'DELETE /api/orders',
      'GET /api/admin/audit',
      'GET /api/users',
      'PATCH /api/v1/nested',
      'POST /api/v1/items',
      'PUT /api/v1/items/:id',
    ]);
  });

  // Runtime/extraction parity: for each table literal, read the member the
  // route uses at runtime, then require the extractor to emit exactly that path
  // (plain tables) or nothing at all (every shape the flattener cannot model).
  it.each([
    ['{ A: "/plain" }', 'T.A', true],
    ['{ N: { A: "/nested" } }', 'T.N.A', true],
    ['{ "A": "/quoted" }', 'T.A', true],
    ['{ A: "/plain" } as const', 'T.A', true],
    ['{ A: "/stale", get A() { return "/actual"; } }', 'T.A', false],
    ['{ N: { A: "/stale", get A() { return "/actual"; } } }', 'T.N.A', false],
    ['{ get A() { return "/getter-only"; } }', 'T.A', false],
    ['{ A: "/stale", ["A"]: "/computed" }', 'T.A', false],
    ['{ A: "/first", A: "/second" }', 'T.A', false],
    ['{ A: "/own", __proto__: { B: "/proto" } }', 'T.A', false],
    ['{ A: "/stale", ...{ A: "/spread" } }', 'T.A', false],
  ] as const)('matches runtime for the table %s read as %s', (table, read, folds) => {
    const runtime = new Function(`const T = ${table.replace(/ as const$/, '')}; return ${read};`)();
    expect(typeof runtime).toBe('string');
    const emitted = urls(`import express from 'express'; const app = express();
      const T = ${table};
      app.get(${read}, handler);`);
    expect(emitted).toEqual(folds ? [`GET ${runtime}`] : []);
  });

  it('keeps a table whose leaves are only read, including inside loops and patterns', () => {
    expect(
      urls(`import express from 'express'; const app = express();
      const T = { A: '/a', B: '/b' };
      for (const x of [T.A]) {}
      for (const k in { [T.B]: 1 }) {}
      const { x = T.A } = {};
      const [y = T.B] = [];
      f({ a: T.A }, [T.B]);
      app.get(T.A, handler);
      app.post(T.B, handler);`).sort(),
    ).toEqual(['GET /a', 'POST /b']);
  });

  // A constant must read exactly as the same literal would, escapes included.
  it.each([
    ['a unicode escape', String.raw`'/a\u002Fb'`],
    ['a braced unicode escape', String.raw`'/caf\u{e9}'`],
    ['a hex escape', String.raw`'/x\x2Dy'`],
    ['an escaped quote', String.raw`'/it\'s'`],
    ['an escape-only template', '`/t\\u0061b`'],
  ])('decodes %s in a constant path exactly as the literal does', (_label, literal) => {
    const direct = urls(`import express from 'express'; const app = express();
      app.get(${literal}, handler);`);
    expect(direct).toHaveLength(1);
    expect(
      urls(`import express from 'express'; const app = express();
      const P = ${literal};
      app.get(P, handler);`),
    ).toEqual(direct);
  });

  it('decodes escapes in the static pieces of an interpolated constant path', () => {
    // Plain string so the escapes reach the parsed source undecoded.
    const source = [
      "import express from 'express'; const app = express();",
      "const BASE = '/api';",
      "const T = { USERS: '/us\\u0065rs' };",
      'app.get(`${BASE}\\u002Fv1${T.USERS}`, handler);',
      "app.post(BASE + '\\x2Fitems', handler);",
    ].join('\n');
    expect(source).toContain('\\u002F');
    expect(urls(source).sort()).toEqual(['GET /api/v1/users', 'POST /api/items']);
  });

  it('folds consts derived from a trusted table, at any depth', () => {
    expect(
      urls(`import express from 'express'; const app = express();
      const T = { A: '/a' };
      const P = T.A;
      const Q = P + '/q';
      const R = ${'`'}${'$'}{Q}/r${'`'};
      app.get(P, handler);
      app.post(Q, handler);
      app.put(R, handler);`).sort(),
    ).toEqual(['GET /a', 'POST /a/q', 'PUT /a/q/r']);
  });

  // A quoted key containing `.` must not collide with the nested path it spells.
  it.each([
    ['{ A: { B: "/actual" }, "A.B": "/wrong" }', 'T.A.B'],
    ['{ "A.B": "/wrong", A: { B: "/actual" } }', 'T.A.B'],
    ['{ "A.B": "/dotted", A: { C: "/other" } }', 'T.A.C'],
  ] as const)('reads nested members of %s by structure, not by dotted text', (table, read) => {
    const runtime = new Function(`const T = ${table}; return ${read};`)();
    expect(
      urls(`import express from 'express'; const app = express();
      const T = ${table};
      app.get(${read}, handler);`),
    ).toEqual([`GET ${runtime}`]);
  });

  // Exact CRLF source: a template's cooked value turns each CRLF into LF.
  it.each([
    ['an interpolated route path', 'app.get(`${BASE}/a' + CRLF + 'b`, handler);'],
    ['an interpolated const', 'const P = `${BASE}/a' + CRLF + 'b`; app.get(P, handler);'],
  ])('normalizes CRLF in %s exactly as the runtime does', (_label, route) => {
    const source = [
      "import express from 'express'; const app = express();",
      "const BASE = '/api';",
      route,
    ].join(CRLF);
    expect(source).toContain(CRLF);
    const runtime = new Function("const BASE = '/api'; return `${BASE}/a" + CRLF + 'b`;')();
    expect(runtime).toBe('/api/a' + LF + 'b');
    expect(urls(source)).toEqual([`GET ${runtime}`]);
  });

  // Express 5.3.0 accepts `/files/${name}` and reads `{name}` as an optional group: it serves
  // `/files/$` and `/files/$name`, never the text `/files/${name}`. The literal is published as
  // written; the same text through a constant is withheld, as any folded text Express 5 reads
  // differently from Express 4 (`${…}` is plain text there).
  it('withholds a string constant that contains ${…}, where the literal is published as written', () => {
    expect(() => createApp().get('/files/${name}', () => undefined)).not.toThrow();
    expect(
      urls(`import express from 'express'; const app = express();
      app.get('/files/\${name}', handler);`),
    ).toEqual(['GET /files/${name}']);
    expect(
      urls(`import express from 'express'; const app = express();
      const FILES = '/files/\${name}';
      app.get(FILES, handler);`),
    ).toEqual([]);
  });

  it('requires every operand of a provider path to have a known string value', () => {
    const calls = [
      "const BASE = '/safe';",
      "app.get('/num/' + 2, h);",
      'app.get(`/bool/${true}`, h);',
      "app.get(`/choice/${BASE ? 'yes' : 'no'}`, h);",
      'app.get(`${BASE}${`/inner/${false}`}`, h);',
      "app.get(`${BASE}${'/all' + '/known'}`, h);",
    ].join('\n');
    for (const setup of [
      "import express from 'express'; const app = express();",
      "import { Hono } from 'hono'; const app = new Hono();",
    ]) {
      expect(urls(setup + calls)).toEqual(['GET /safe/all/known']);
    }
  });

  it('compares table keys and binding uses by their runtime names', () => {
    const body = String.raw`
      const D = { A: '/live', \u0041: '/other' };
      app.get(D.A, other);
      app.get('/live', live);
      const W = { A: '/write-old' }; \u0057.A = '/write-real';
      app.get(W.A, other);
      const E = { A: '/alias-old' }; const alias = \u0045; alias.A = '/alias-real';
      app.get(E.A, other);
      const K = { \u{41}: '/safe-key' }; app.get(K.A, live);
      const \u0052 = '/written'; app.get(\u0052, live); app.get(R + '/read', live);
      const P = '/outer'; { const \u0050 = '/inner'; app.get(P, other); }
      function live() {} function other() {}
    `;
    const entries = routes("import express from 'express'; const app = express();" + body);
    expect(entries.map(({ routePath, handlerName }) => [routePath, handlerName])).toEqual([
      ['/live', 'live'],
      ['/safe-key', 'live'],
      ['/written', 'live'],
      ['/written/read', 'live'],
    ]);
  });

  const packages = createTempDirPool('express-route-versions-');

  it('uses the package importing Express to interpret folded optional parameters', async () => {
    const root = packages.dir();
    mkdirSync(path.join(root, 'legacy'));
    writeFileSync(path.join(root, 'package.json'), '{"dependencies":{"express":"^5.3.0"}}');
    writeFileSync(path.join(root, 'legacy/package.json'), '{"dependencies":{"express":"^4.21.2"}}');
    const config = await typescriptScopeResolver.loadResolutionConfig?.(root);
    const files = {
      'legacy/router.ts': `import express from 'express'; export const router = express.Router();`,
      'server.ts': `import express from 'express'; import { router } from './legacy/router';
        const modern = express();
        const OPTIONAL = '/items/:id?';
        try { modern.get(OPTIONAL, handle); } catch {}
        router.get(OPTIONAL, handle);
        function handle(req, res) { res.end('items'); }`,
    };
    const routes = typescriptProvider.resolveRouteFacts?.(
      Object.entries(files).map(([filePath, source]) => ({
        filePath,
        facts: facts(source, filePath),
      })),
      {
        resolveImportTargets: (_, name) => (name === './legacy/router' ? ['legacy/router.ts'] : []),
        resolutionConfigFor: () => config,
      },
    );
    // `lineNumber` is the 0-based syntax row of the registration call.
    const serverRows = files['server.ts'].split(LF);
    const row = serverRows.findIndex((line) => line.includes('router.get(OPTIONAL, handle)'));
    expect(row).toBeGreaterThanOrEqual(0);
    expect(routes?.map(({ routePath, lineNumber }) => [routePath, lineNumber])).toEqual([
      ['/items/:id?', row],
    ]);
  });

  async function foldedRoutes(manifest: string, filePath: string, source: string) {
    const root = packages.dir();
    writeFileSync(path.join(root, 'package.json'), manifest);
    const config = await typescriptScopeResolver.loadResolutionConfig?.(root);
    return typescriptProvider
      .resolveRouteFacts?.([{ filePath, facts: facts(source, filePath) }], {
        resolveImportTargets: () => [],
        resolutionConfigFor: () => config,
      })
      ?.map(({ routePath }) => routePath);
  }

  const optionalRoute = (route: string) => `import express from 'express'; const app = express();
    const OPTIONAL = '${route}'; try { app.get(OPTIONAL, handle); } catch {}
    function handle() {}`;

  // A child router under a constant mount path that Express cannot be shown to accept is
  // withheld, never served at the root: Express 5.3.0 throws on `/files/*` and `/x(y)` and
  // answers 404 for `/users` under `/v{1}`.
  it.each(
    ['^4.21.2', '^5.3.0'].flatMap((range) =>
      [
        ['/api', ['/api/users']],
        ['/files/*', []],
        ['/v{1}', []],
        ['/x(y)', []],
      ].map(([mountPath, expected]) => [range, mountPath, expected] as const),
    ),
  )(
    'with express %s, mounts a child router under the constant path %j as %j',
    async (range, mountPath, expected) => {
      const source = `import express from 'express'; const app = express(); const child = express.Router();
      const MOUNT = '${mountPath}'; child.get('/users', handle); app.use(MOUNT, child); function handle() {}`;
      const manifest = JSON.stringify({ dependencies: { express: range } });
      expect(await foldedRoutes(manifest, 'server.ts', source)).toEqual(expected);
    },
  );

  it.each(['server.ts', 'src/api/server.ts'])(
    'applies an Express 4 dependency declared only in the root manifest to %s',
    async (filePath) => {
      const source = optionalRoute('/items/:id?');
      expect(
        await foldedRoutes('{"dependencies":{"express":"^4.21.2"}}', filePath, source),
      ).toEqual(['/items/:id?']);
      expect(await foldedRoutes('{"dependencies":{"express":"^5.3.0"}}', filePath, source)).toEqual(
        [],
      );
    },
  );

  // The judge is semver: a range selects Express 4 only when it admits a version and every
  // version it admits has major 4.
  it.each([
    ['^4.21.2', true],
    ['~4.18', true],
    ['4.x', true],
    ['4', true],
    ['4.17.1', true],
    ['v4.1.0', true],
    ['>=4.0.0 <5.0.0', true],
    ['>= 4.0.0 < 5', true],
    ['>=4.17 <=4.21.2', true],
    ['4.0.0 - 4.9.9', true],
    ['^4.0.0 || ~4.18', true],
    ['>=4', false],
    ['>=4.0.0 <6', false],
    ['*', false],
    ['', false],
    ['4 || 5', false],
    // semver: whitespace may follow a whole operator (`>= 4`, `~> 4.1`, `^ 4.17`, `= 4`) ...
    ['>= 4 <5', true],
    ['>=4 < 5', true],
    ['^ 4.17', true],
    ['~> 4.1', true],
    ['= 4', true],
    // ... but not split it: validRange('> = 4 < 5') is null, so it is no range at all.
    ['> = 4 < 5', false],
    ['>=4 < = 5', false],
    ['>=v 4', false],
    ['4 -5', false],
    // semver: a number after a wildcard is no range (`validRange('4.x.1')` is null) ...
    ['4.x.1', false],
    ['4.*.2', false],
    ['x.1', false],
    ['=4.x.1', false],
    ['>=4.x.1 <5', false],
    ['>=4 <5.x.1', false],
    ['4.x.1 || 4', false],
    // ... except under a caret or tilde and in a hyphen range, where semver drops it.
    ['^4.x.1', true],
    ['~4.x.1', true],
    ['~> 4.x.1', true],
    ['4.x.1 - 4.9', true],
    ['4.0 - 4.x.1', true],
    ['4.x.x', true],
    ['4.x.*', true],
    // semver: a numeric part with a leading zero is no version (`validRange('04')` is null).
    ['04', false],
    ['4.01', false],
    ['^04.1.0', false],
    ['>=04 <5', false],
    // semver drops build metadata and skips `v` and `=` written before a version ...
    ['4.17.1+build.5', true],
    // semver removes every build suffix: `validRange('4.17.1+build+extra')` is `4.17.1`, and
    // `validRange('4.17.1++a')` is null because a `+` with nothing after it stays.
    ['4.17.1+build+extra', true],
    ['4.17.1++a', false],
    ['^4.1+b', true],
    ['4.17.1+', false],
    ['^=4', true],
    ['==4', true],
    ['>= =4 <5', true],
    ['=4 - 4.9', true],
    // ... but refuses a hyphen range whose endpoint writes `=` before a complete version.
    ['=4.1.2 - 4.9', false],
    ['4.0 - =4.1.2', false],
    // semver: a number above the largest safe integer is no version, and a partial written at it
    // is no range (its upper bound needs the next integer); the classifier refuses both.
    ['4.999999999999999', true],
    ['^4.9007199254740992', false],
    ['4.9007199254740991', false],
    ['4.0.99999999999999999', false],
    // ... but a lower bound just below the limit is a range: semver reads `>4.9007199254740990 <5`
    // as `>=4.9007199254740991.0 <5.0.0-0`, and `4.9007199254740991.0` is a version it admits
    // (`valid` and `satisfies` both accept it), so the range selects Express 4 only. With the
    // minor written at the limit semver finds no range (`validRange('>4.9007199254740991 <5')` is
    // null).
    ['>4.9007199254740990 <5', true],
    ['>4.0.9007199254740990 <4.1', true],
    ['<=4.9007199254740990 >=4', true],
    ['>4.9007199254740991 <5', false],
    // A part written AT the limit is a version (`4.9007199254740991.0`). A comparator that writes
    // it is a range unless npm would have to raise that very part to form its bound.
    ['>=4.9007199254740991 <5', true],
    ['^4.9007199254740991', true],
    ['=4.9007199254740991.0', true],
    ['<=4.9007199254740991.9007199254740991 >=4', true],
    ['~4.9007199254740991', false],
    ['<=4.9007199254740991 >=4', false],
    // No version lies between the last one of major 4 and 5.0.0: semver reads the range and it
    // admits nothing.
    ['>4.9007199254740991.9007199254740991 <5', false],
    // Under a caret or tilde npm drops what follows a wildcard unread, whatever its size.
    ['^4.x.9007199254740992', true],
    // A caret keeps its leftmost part that is not zero: `^0.0` ends before 0.1.0 and `^0.0.3`
    // before 0.0.4, so `^0.0 >=0.5` admits nothing and the rest of the range decides.
    ['^0.0 >=0.5 || ^4.17', true],
    ['^0.1 >=0.5 || 4.x', true],
    ['^0.0.3 >=0.0.4 || ^4', true],
    ['^0 >=1 || ^4.17', true],
    ['^0.1.2 <=0.1.2 || ^4.17', false],
    ['^0.1 || ^4', false],
    ['^5.3.0', false],
    ['>=3 <5', false],
    ['<5', false],
    ['>4.0.0', false],
    ['latest', false],
    ['npm:express@4', false],
    ['workspace:*', false],
  ])('classifies the express range %j as Express 4 only: %s', (range, expected) => {
    expect(rangeIsExpressFour(range)).toBe(expected);
    expect(declaresExpressFour({ dependencies: { express: range } })).toBe(expected);
  });

  it('requires every express declaration of a manifest to be Express 4 only', () => {
    expect(
      declaresExpressFour({
        dependencies: { express: '^4.21.2' },
        devDependencies: { express: '>=4.0.0 <5.0.0' },
      }),
    ).toBe(true);
    expect(
      declaresExpressFour({
        dependencies: { express: '^4.21.2' },
        devDependencies: { express: '>=4' },
      }),
    ).toBe(false);
    expect(declaresExpressFour({ dependencies: { hono: '^4.0.0' } })).toBe(false);
  });

  const deepDir = Array.from({ length: 25 }, (_, i) => `d${i}`).join('/');

  // Past the 24-level discovery depth the workspace scan is truncated; the manifest nearest to
  // the file still decides which Express interprets its route paths.
  it.each([
    ['a root Express 4 manifest', '^4.21.2', null, ['/items/:id?']],
    [
      'a deep Express 4 manifest under a root Express 5',
      '^5.3.0',
      '>=4.0.0 <5.0.0',
      ['/items/:id?'],
    ],
    ['a deep Express 5 manifest under a root Express 4', '^4.21.2', '^5.3.0', []],
  ])(
    'applies %s to a file beyond the truncated workspace scan',
    async (_label, rootExpress, deepExpress, expected) => {
      const root = packages.dir();
      const filePath = `${deepDir}/server.ts`;
      mkdirSync(path.join(root, deepDir), { recursive: true });
      writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({ dependencies: { express: rootExpress } }),
      );
      if (deepExpress) {
        writeFileSync(
          path.join(root, deepDir, 'package.json'),
          JSON.stringify({ dependencies: { express: deepExpress } }),
        );
      }
      const source = optionalRoute('/items/:id?');
      for (const options of [undefined, { scanFiles: [filePath] }]) {
        const config = { nodeWorkspacePackages: await loadNodeWorkspacePackages(root, options) };
        const resolved = typescriptProvider.resolveRouteFacts?.(
          [{ filePath, facts: facts(source, filePath) }],
          { resolveImportTargets: () => [], resolutionConfigFor: () => config },
        );
        expect(resolved?.map(({ routePath }) => routePath)).toEqual(expected);
      }
    },
  );

  // `require('express')` resolves upward from the importing file (node: a package without its
  // own `express` gets the nearest ancestor's), so the nearest manifest that declares express,
  // in any version, decides; no declaring manifest means not Express 4.
  const express = (range: string) => JSON.stringify({ dependencies: { express: range } });
  const bare = JSON.stringify({ name: 'nested' });
  const deepFive = `${deepDir}/e5`;
  it.each([
    [
      'a nested manifest without express under Express 4',
      { '': express('^4.21.2'), pkg: bare },
      'pkg/src',
      ['/items/:id?'],
    ],
    [
      'two nested manifests without express under Express 4',
      { '': express('^4.21.2'), pkg: bare, 'pkg/inner': bare },
      'pkg/inner/src',
      ['/items/:id?'],
    ],
    [
      'a nested Express 5 under Express 4',
      { '': express('^4.21.2'), pkg: express('^5.3.0') },
      'pkg/src',
      [],
    ],
    [
      'a nested Express 4 under Express 5',
      { '': express('^5.3.0'), pkg: express('~4.21.0') },
      'pkg/src',
      ['/items/:id?'],
    ],
    [
      'a nested Express 5 declared as a dev dependency',
      { '': express('^4.21.2'), pkg: JSON.stringify({ devDependencies: { express: '^5.3.0' } }) },
      'pkg/src',
      [],
    ],
    [
      'a nested manifest that declares Express 4 and a range that admits 5',
      {
        '': express('^4.21.2'),
        pkg: JSON.stringify({
          dependencies: { express: '^4.21.2' },
          devDependencies: { express: '>=4' },
        }),
      },
      'pkg/src',
      [],
    ],
    ['no manifest declares express', { '': bare, pkg: bare }, 'pkg/src', []],
    [
      'a manifest without express beyond the truncated scan under Express 4',
      { '': express('^4.21.2'), [`${deepDir}/mid`]: bare, [`${deepDir}/mid/leaf`]: bare },
      `${deepDir}/mid/leaf/src`,
      ['/items/:id?'],
    ],
    [
      'a manifest without express under a deep Express 5 under Express 4',
      { '': express('^4.21.2'), [deepFive]: express('^5.3.0'), [`${deepFive}/x`]: bare },
      `${deepFive}/x/src`,
      [],
    ],
    [
      'a manifest without express under a deep Express 4 under Express 5',
      { '': express('^5.3.0'), [deepFive]: express('^4.21.2'), [`${deepFive}/x`]: bare },
      `${deepFive}/x/src`,
      ['/items/:id?'],
    ],
  ])(
    'applies the nearest manifest that declares express: %s',
    async (_label, manifests, dir, expected) => {
      const root = packages.dir();
      for (const [at, manifest] of Object.entries(manifests)) {
        mkdirSync(path.join(root, at), { recursive: true });
        writeFileSync(path.join(root, at, 'package.json'), manifest);
      }
      mkdirSync(path.join(root, dir), { recursive: true });
      const filePath = `${dir}/server.ts`;
      const source = optionalRoute('/items/:id?');
      for (const options of [undefined, { scanFiles: [filePath] }]) {
        const config = { nodeWorkspacePackages: await loadNodeWorkspacePackages(root, options) };
        const resolved = typescriptProvider.resolveRouteFacts?.(
          [{ filePath, facts: facts(source, filePath) }],
          { resolveImportTargets: () => [], resolutionConfigFor: () => config },
        );
        expect(resolved?.map(({ routePath }) => routePath)).toEqual(expected);
      }
    },
  );

  // path-to-regexp 0.1.12, the matcher of Express 4, rewrites only `.`, `*` and `/(` in a
  // literal and reads a parameter name as `\w+`, so a non-ASCII literal segment is plain text.
  it.each(['/café/:id?', '/日本/:id?', '/a/ü-é_~/:id?'])(
    'folds the Express 4 optional parameter of %s',
    async (route) => {
      const manifest = '{"dependencies":{"express":"~4.21.0"}}';
      expect(await foldedRoutes(manifest, 'server.ts', optionalRoute(route))).toEqual([route]);
    },
  );

  // path-to-regexp 8.4.0 (Express 5) matches `/items/42` against `/items/:índice` with the
  // parameter `índice`; the Express 4 name grammar `\\w+` finds no parameter there, so the same
  // text is a literal path. A FOLDED name the two versions read differently is withheld under every
  // manifest, and one they read alike is published. The literal spelling of the same text is
  // published as written: the table 'a literal and the same text through a constant' states it.
  it.each(
    ['~4.21.0', '^5.3.0', undefined].flatMap((range) =>
      (
        [
          ['/items/:id', ['/items/:id']],
          ['/items/:item_2', ['/items/:item_2']],
          ['/items/:índice', []],
          ['/items/:idé', []],
          ['/items/:$id', []],
        ] as const
      ).map(([route, expected]) => [range ?? 'not declared', route, expected, range] as const),
    ),
  )('with express %s, folds the constant %j to %j', async (_label, route, expected, range) => {
    const manifest = JSON.stringify(range ? { dependencies: { express: range } } : {});
    expect(await foldedRoutes(manifest, 'server.ts', optionalRoute(route))).toEqual([...expected]);
  });

  // `app.use(P, router).get('/health', h)`: `use` returns the application unless it throws.
  // Express 5.3.0 throws on `/ab+cd`, `/x(y)` and `/:a:b`; the documented Express 4 grammar
  // (path-to-regexp 0.1.x, not run here) accepts them. So the chained route is published when the
  // manifest shows Express 4 and withheld otherwise, and the mount never serves `/child` at the root.
  it.each([
    ...['/ab+cd', '/x(y)', '/:a:b'].flatMap((mount) =>
      (
        [
          ['~4.21.0', true],
          ['^5.3.0', false],
          [undefined, false],
        ] as const
      ).map(([range, continues]) => [range ?? 'not declared', mount, continues, range] as const),
    ),
    // Neither major throws on a parameter name they read differently (Express 5.3.0 accepts
    // `/:índice` and `/:$id`; for Express 4 they are plain text), so the chain goes on always.
    ...['/:índice', '/:$id'].flatMap((mount) =>
      ['~4.21.0', '^5.3.0', undefined].map(
        (range) => [range ?? 'not declared', mount, true, range] as const,
      ),
    ),
  ])(
    'with express %s, a route chained after the constant mount %j is published: %j',
    async (_label, mount, continues, range) => {
      const manifest = JSON.stringify(range ? { dependencies: { express: range } } : {});
      const source = `import express from 'express'; const app = express();
        const router = express.Router(); router.get('/child', handle);
        const MOUNT = '${mount}'; app.use(MOUNT, router).get('/health', handle);
        function handle() {}`;
      const published = (await foldedRoutes(manifest, 'server.ts', source)) ?? [];
      expect(published.includes('/health')).toBe(continues);
      expect(published).not.toContain('/child');
    },
  );

  it('keeps a non-ASCII parameter name unresolved on Express 4', async () => {
    const manifest = '{"dependencies":{"express":"~4.21.0"}}';
    expect(await foldedRoutes(manifest, 'server.ts', optionalRoute('/items/:índice?'))).toEqual([]);
  });

  it('checks folded paths against the resolved router at registrations, builders, mounts and helper calls', () => {
    const router = Router();
    // Express 5 (path-to-regexp 8) rejects both: `?` is no longer an operator, and two
    // parameters need text between them, so `/adjacent/:a:b` throws rather than reading `:a` and `:b`.
    expect(() => router.get('/items/:id?', () => undefined)).toThrow(/Unexpected \? at index/);
    expect(() => router.get('/adjacent/:a:b', () => undefined)).toThrow(
      /Missing text before "b" param/,
    );
    expect(() => router.use('/docs{/v2}', () => undefined)).not.toThrow();
    const result = resolve({
      'routes.ts': `
        import express from 'express'; import { Hono } from 'hono';
        const app = express(); const hono = new Hono();
        const BAD = '/items/:id?'; const ADJACENT = '/adjacent/:a:b';
        try { app.get(BAD, h).get('/unreachable', h); } catch {}
        try { app.route(BAD).get(h); } catch {}
        try { app.get(ADJACENT, h); } catch {}
        function wire(target, path) { target.get(path, h); }
        try { wire(app, BAD); } catch {}
        const router = express.Router(); router.get('/child', h);
        try { app.use(BAD, router).get('/unreachable-mount', h); } catch {}
        const DOCS = '/docs{/v2}'; function afterMount() {}
        app.use(DOCS, (_req, _res, next) => next()).get('/after-mount', afterMount);
        const MOUNT = '/prefix//mount';
        app.use(MOUNT, (_req, _res, next) => next()).get('/after-double-mount', afterMount);
        hono.get(BAD, h);
        const NAMED = '/plain/:id'; wire(app, NAMED);
        app.get('/control', h);`,
    });
    expect(
      result.registrations.map(({ framework, route }) => [framework, route.routePath]).sort(),
    ).toEqual([
      ['express', '/after-double-mount'],
      ['express', '/after-mount'],
      ['express', '/child'],
      ['express', '/control'],
      ['express', '/plain/:id'],
      ['hono', '/items/:id?'],
    ]);
    expect(
      composeFrameworkRoutePaths(result)
        .map(({ routePath }) => routePath)
        .sort(),
    ).toEqual(['/after-double-mount', '/after-mount', '/control', '/items/:id?', '/plain/:id']);
    expect(
      result.registrations.find(({ route }) => route.routePath === '/after-mount')?.route
        .handlerName,
    ).toBe('afterMount');
  });

  // `use` and the verb methods return the application, so a call after a registration whose own
  // path is withheld still registers. Each first path is one Express 5.3.0 accepts (checked by the
  // test itself); the registration of the first call is withheld, its chain is not. Hono accepts
  // every path, so only an unreadable one is withheld there.
  describe('a chained call after a registration whose own path is withheld', () => {
    const PATHS = [
      ['absent', 'process.env.PREFIX', '/runtime'],
      ['unknown', "'/v{1}'", '/v{1}'],
      ['unknown', "'/files/*name'", '/files/*name'],
      // Only the parameter name is read differently by the two majors; neither throws.
      ['unknown', "'/:índice'", '/:índice'],
      ['unknown', "'/:$id'", '/:$id'],
    ] as const;
    const SETUP = `import express from 'express'; const app = express();`;
    const published = (source: string) =>
      composeFrameworkRoutePaths(resolve({ 'server.ts': source })).map(
        ({ httpMethod, routePath }) => `${httpMethod} ${routePath}`,
      );

    it.each(PATHS)(
      'continues after app.use with a %s mount path %s and never serves the child at the root',
      (_kind, expression, accepted) => {
        const app = createApp();
        expect(app.use(accepted, Router())).toBe(app);
        expect(
          published(`${SETUP} const router = express.Router(); router.get('/child', h);
            const P = ${expression}; app.use(P, router).get('/after', h).post('/more', h);`),
        ).toEqual(['GET /after', 'POST /more']);
      },
    );

    it.each(PATHS)('continues after app.get with a %s path %s', (_kind, expression, accepted) => {
      const app = createApp();
      expect(app.get(accepted, () => undefined)).toBe(app);
      expect(
        published(
          `${SETUP} const P = ${expression}; app.get(P, h).post('/after', h).use('/mw', h).get('/last', h);`,
        ),
      ).toEqual(['POST /after', 'GET /last']);
    });

    // Express 5.3.0 throws on all three, and a call chained after a throw never ran. Judged like
    // the same text through a constant: with no sign of Express 4 the registration is withheld,
    // the chain ends, and the child is never served at the root. The Express 4 rows are below
    // ('a path written as a string literal').
    it.each(['/ab+cd', '/x(y)', '/:a:b'])(
      'ends the chain after app.use with the literal mount path %s when no manifest shows Express 4',
      (rejected) => {
        expect(() => createApp().use(rejected, Router())).toThrow();
        expect(
          published(`${SETUP} const router = express.Router(); router.get('/child', h);
            app.use('${rejected}', router).get('/health', h);`),
        ).toEqual([]);
      },
    );

    it.each(['/ab+cd', '/x(y)', '/:a:b'])(
      'ends the chain after app.use with the constant mount path %s when no manifest shows Express 4',
      (versionSensitive) => {
        expect(
          published(`${SETUP} const router = express.Router(); router.get('/child', h);
            const P = '${versionSensitive}'; app.use(P, router).get('/health', h);`),
        ).not.toContain('GET /health');
      },
    );

    it('ends the chain after an optional parameter without Express 4 evidence, as Express 5.3.0 throws on it', () => {
      expect(() => createApp().get('/items/:id?', () => undefined)).toThrow(/Unexpected \?/);
      expect(
        published(`${SETUP} const P = '/items/:id?'; app.get(P, h).get('/unreachable', h);`),
      ).toEqual([]);
    });

    it('continues after a Hono registration whose path is unreadable, and after Hono use', () => {
      const source = `import { Hono } from 'hono'; const app = new Hono();
        const P = process.env.PATH_X; app.get(P, h).post('/after', h);
        app.use('*', h).get('/after-use', h); app.use(P, h).get('/after-use-p', h);`;
      expect(published(source)).toEqual(['POST /after', 'GET /after-use', 'GET /after-use-p']);
    });
  });

  // A path written as a string literal is judged like the same text through a constant as far as
  // a throw goes. Express 5.3.0 is installed and each row says what it does with the path (checked
  // by the test itself). Express 4 is not installed: its rows rest on the documented grammar
  // (path-to-regexp 0.1.x reads `+`, `(` and `?` as operators, and `:a:b` as two parameters). A
  // literal on Express 4 is published as written, as before. Hono accepts every path.
  describe('a path written as a string literal', () => {
    type Row = {
      shape: string;
      /** The registration on the installed Express; omitted for Hono. */
      call?: (app: ReturnType<typeof createApp>) => unknown;
      /** Whether Express 5.3.0 throws on it. */
      throws?: boolean;
      source: string;
      express4: string[];
      otherwise: string[];
    };
    const SETUP = `import express from 'express'; const app = express(); function h() {}`;
    const ROUTER = `const router = express.Router(); router.get('/child', h);`;
    const rejectedRows: Row[] = [
      ...['/ab+cd', '/x(y)', '/:a:b'].map((mount) => ({
        shape: `app.use(${mount}, router).get('/health', h)`,
        call: (app: ReturnType<typeof createApp>) => app.use(mount, Router()),
        throws: true,
        source: `${SETUP} ${ROUTER} app.use('${mount}', router).get('/health', h);`,
        express4: [`${mount}/child`, '/health'],
        otherwise: [],
      })),
      {
        shape: "app.get('/items/:id?', h).get('/after', h)",
        call: (app) => app.get('/items/:id?', () => undefined),
        throws: true,
        source: `${SETUP} app.get('/items/:id?', h).get('/after', h);`,
        express4: ['/after', '/items/:id?'],
        otherwise: [],
      },
      {
        shape: "app.post('/ab+cd', h).use('/mw', h).get('/after', h)",
        call: (app) => app.post('/ab+cd', () => undefined),
        throws: true,
        source: `${SETUP} app.post('/ab+cd', h).use('/mw', h).get('/after', h);`,
        express4: ['/ab+cd', '/after'],
        otherwise: [],
      },
      {
        shape: "app.route('/ab+cd').get(h) then a control route",
        call: (app) => app.route('/ab+cd'),
        throws: true,
        source: `${SETUP} app.route('/ab+cd').get(h); app.get('/control', h);`,
        express4: ['/ab+cd', '/control'],
        otherwise: ['/control'],
      },
      {
        shape: "app.use(['/ok', '/ab+cd'], router).get('/health', h)",
        call: (app) => app.use(['/ok', '/ab+cd'], Router()),
        throws: true,
        source: `${SETUP} ${ROUTER} app.use(['/ok', '/ab+cd'], router).get('/health', h);`,
        express4: ['/ab+cd/child', '/health', '/ok/child'],
        otherwise: [],
      },
      {
        shape: "app.get(['/ok', '/items/:id?'], h).get('/after', h)",
        call: (app) => app.get(['/ok', '/items/:id?'], () => undefined),
        throws: true,
        source: `${SETUP} app.get(['/ok', '/items/:id?'], h).get('/after', h);`,
        express4: ['/after', '/items/:id?', '/ok'],
        otherwise: [],
      },
      {
        shape: 'a literal forwarded to a helper that registers on its parameter',
        call: (app) => app.get('/ab+cd', () => undefined),
        throws: true,
        source: `${SETUP} function wire(target, path) { target.get(path, h); }
          wire(app, '/ab+cd'); app.get('/control', h);`,
        express4: ['/ab+cd', '/control'],
        otherwise: ['/control'],
      },
      {
        shape: "a Router: r.get('/items/:id?', h).get('/after', h) mounted at /api",
        call: () => Router().get('/items/:id?', () => undefined),
        throws: true,
        source: `${SETUP} const r = express.Router();
          r.get('/items/:id?', h).get('/after', h); app.use('/api', r);`,
        express4: ['/api/after', '/api/items/:id?'],
        otherwise: [],
      },
    ];
    // Nothing changes for these, whatever the manifest says: Express 5.3.0 accepts them (checked by
    // the test itself), or the classifier does not know it to throw (Hono rows).
    const unchangedRows: Row[] = [
      ...['/plain/:id', '/v{1}', '/files/*name', '/:índice', '/:$id', '/docs{/v2}'].map(
        (mount) => ({
          shape: `app.use(${mount}, router).get('/health', h)`,
          call: (app: ReturnType<typeof createApp>) => app.use(mount, Router()),
          throws: false,
          source: `${SETUP} ${ROUTER} app.use('${mount}', router).get('/health', h);`,
          express4: [`${mount}/child`, '/health'],
          otherwise: [`${mount}/child`, '/health'],
        }),
      ),
      // Published normalized, as the composition step has always done for a literal.
      ...[
        ['/a//b', '/a/b'],
        ['/a/', '/a'],
      ].map(([route, published]) => ({
        shape: `app.get(${route}, h).get('/after', h)`,
        call: (app: ReturnType<typeof createApp>) => app.get(route, () => undefined),
        throws: false,
        source: `${SETUP} app.get('${route}', h).get('/after', h);`,
        express4: [published, '/after'],
        otherwise: [published, '/after'],
      })),
      {
        shape: "an array of accepted paths: app.get(['/ok', '/v{1}'], h).get('/after', h)",
        call: (app) => app.get(['/ok', '/v{1}'], () => undefined),
        throws: false,
        source: `${SETUP} app.get(['/ok', '/v{1}'], h).get('/after', h);`,
        express4: ['/after', '/ok', '/v{1}'],
        otherwise: ['/after', '/ok', '/v{1}'],
      },
      {
        shape: "a path without a leading slash: app.get('items', h).get('/after', h)",
        call: (app) => app.get('items', () => undefined),
        throws: false,
        source: `${SETUP} app.get('items', h).get('/after', h);`,
        express4: ['/after'],
        otherwise: ['/after'],
      },
      {
        shape: "Hono: app.get('/ab+cd', h).post('/items/:id?', h).use('/x(y)', h).get('/after', h)",
        source: `import { Hono } from 'hono'; const app = new Hono(); function h() {}
          app.get('/ab+cd', h).post('/items/:id?', h).use('/x(y)', h).get('/after', h);`,
        express4: ['/ab+cd', '/after', '/items/:id?'],
        otherwise: ['/ab+cd', '/after', '/items/:id?'],
      },
    ];
    const manifests = [
      ['~4.21.0', true],
      ['^5.3.0', false],
      [undefined, false],
    ] as const;
    const cases = [...rejectedRows, ...unchangedRows].flatMap((row) =>
      manifests.map(
        ([range, isExpress4]) =>
          [
            range ?? 'not declared',
            row.shape,
            row,
            range,
            isExpress4 ? row.express4 : row.otherwise,
          ] as const,
      ),
    );

    it.each(cases)(
      'with express %s, publishes %s as expected',
      async (_label, _shape, row, range, expected) => {
        if (row.call) {
          const call = row.call;
          if (row.throws) expect(() => call(createApp())).toThrow();
          else expect(() => call(createApp())).not.toThrow();
        }
        const manifest = JSON.stringify(range ? { dependencies: { express: range } } : {});
        const found = (await foldedRoutes(manifest, 'server.ts', row.source)) ?? [];
        expect([...found].sort(compareCodeUnits)).toEqual([...expected].sort(compareCodeUnits));
      },
    );
  });

  // What `app.get(P, h).get('/after', h)` publishes for a path written as a literal and for the same
  // text through a constant, by class of path and by what the manifest shows. Express 5.3.0 is
  // installed and the table checks what it does with each path; Express 4 is not installed, its
  // column rests on its documented grammar. A row either publishes the same for both spellings, or
  // says in `reason` why a literal and a constant differ.
  describe('a literal and the same text through a constant', () => {
    type Published = readonly string[];
    /** The routes in the order of the manifests: Express 4 shown, Express 5 shown, not declared. */
    type Cells = readonly [Published, Published, Published];
    interface SpellingRow {
      kind: string;
      route: string;
      rejectedByExpress5: boolean;
      literal: Cells;
      constant: Cells;
      reason?: string;
    }
    const accepted = (route: string, kind: string): SpellingRow => ({
      kind,
      route,
      rejectedByExpress5: false,
      literal: [
        [route, '/after'],
        [route, '/after'],
        [route, '/after'],
      ],
      constant: [
        [route, '/after'],
        [route, '/after'],
        [route, '/after'],
      ],
    });
    const FOLDED_NAME =
      'a folded path whose meaning differs between the two versions is withheld, the literal is published as written';
    const readDifferently = (route: string): SpellingRow => ({
      ...accepted(route, 'accepted by both, read differently'),
      constant: [['/after'], ['/after'], ['/after']],
      reason: FOLDED_NAME,
    });
    const rows: SpellingRow[] = [
      accepted('/items/:id', 'accepted by both, read alike'),
      accepted('/plain/:item_2/x', 'accepted by both, read alike'),
      {
        kind: 'rejected by Express 5, an optional parameter for Express 4',
        route: '/items/:id?',
        rejectedByExpress5: true,
        literal: [['/after', '/items/:id?'], [], []],
        constant: [['/after', '/items/:id?'], [], []],
      },
      ...['/api/*', '/a*', '/x(y)', '/:id(\\d+)'].map((route) => ({
        kind: 'rejected by Express 5, no Express 4 reading stated',
        route,
        rejectedByExpress5: true,
        literal: [['/after', route], [], []] as const,
        constant: [['/after'], [], []] as const,
        reason:
          'a folded path Express 5 rejects stays withheld on Express 4, the literal is published as written',
      })),
      readDifferently('/items/:índice'),
      readDifferently('/:$id'),
      readDifferently('/v{1}'),
      readDifferently('/files/*name'),
      readDifferently('/foo${bar}'),
      {
        kind: 'not normalized: doubled slash',
        route: '/a//b',
        rejectedByExpress5: false,
        literal: [
          ['/a/b', '/after'],
          ['/a/b', '/after'],
          ['/a/b', '/after'],
        ],
        constant: [['/after'], ['/after'], ['/after']],
        reason:
          'a folded path that normalization would change is withheld, the literal is published normalized',
      },
      {
        kind: 'not normalized: trailing slash',
        route: '/a/',
        rejectedByExpress5: false,
        literal: [
          ['/a', '/after'],
          ['/a', '/after'],
          ['/a', '/after'],
        ],
        constant: [['/after'], ['/after'], ['/after']],
        reason:
          'a folded path that normalization would change is withheld, the literal is published normalized',
      },
    ];
    const manifests = [
      ['~4.21.0', 0],
      ['^5.3.0', 1],
      [undefined, 2],
    ] as const;
    const SETUP = `import express from 'express'; const app = express(); function h() {}`;
    const sources = (route: string) => ({
      literal: `${SETUP} app.get(${JSON.stringify(route)}, h).get('/after', h);`,
      constant: `${SETUP} const P = ${JSON.stringify(route)}; app.get(P, h).get('/after', h);`,
    });
    const published = async (range: string | undefined, source: string) =>
      [
        ...((await foldedRoutes(
          JSON.stringify(range ? { dependencies: { express: range } } : {}),
          'server.ts',
          source,
        )) ?? []),
      ].sort(compareCodeUnits);

    it.each(rows)('states the class %#: $kind $route', (row) => {
      const throws = () => createApp().get(row.route, () => undefined);
      if (row.rejectedByExpress5) expect(throws).toThrow();
      else expect(throws).not.toThrow();
      const differs = JSON.stringify(row.literal) !== JSON.stringify(row.constant);
      expect(differs).toBe(row.reason !== undefined);
    });

    it.each(
      rows.flatMap((row) =>
        manifests.map(([range, column]) => [range ?? 'not declared', row, range, column] as const),
      ),
    )('with express %s, publishes %#', async (_label, row, range, column) => {
      const { literal, constant } = sources(row.route);
      expect(await published(range, literal)).toEqual(
        [...row.literal[column]].sort(compareCodeUnits),
      );
      expect(await published(range, constant)).toEqual(
        [...row.constant[column]].sort(compareCodeUnits),
      );
    });

    it('has a row for every class of path', () => {
      expect([...new Set(rows.map(({ kind }) => kind))].sort(compareCodeUnits)).toEqual([
        'accepted by both, read alike',
        'accepted by both, read differently',
        'not normalized: doubled slash',
        'not normalized: trailing slash',
        'rejected by Express 5, an optional parameter for Express 4',
        'rejected by Express 5, no Express 4 reading stated',
      ]);
    });
  });

  it.each([
    [
      'Express',
      "import express from 'express'; const app = express(); app.enable('strict routing');",
    ],
    ['Hono', "import { Hono } from 'hono'; const app = new Hono({ strict: true });"],
  ])(
    'preserves %s handlers when folded paths would normalize to another registration',
    (_, setup) => {
      const result = resolve({
        'routes.ts': `${setup}
        function folded() {} function single() {} function nextRoute() {}
        const DUP = '/dual//spelling'; app.get(DUP, folded);
        app.get('/dual/spelling', single);
        const ONLY = '/only//double'; app.get(ONLY, folded).get('/after-verb', nextRoute);
        const TAIL = '/dual-tail/'; app.get(TAIL, folded);
        app.get('/dual-tail', single);`,
      });
      expect(
        composeFrameworkRoutePaths(result)
          .map(({ routePath, handlerName }) => [routePath, handlerName])
          .sort(),
      ).toEqual([
        ['/after-verb', 'nextRoute'],
        ['/dual-tail', 'single'],
        ['/dual/spelling', 'single'],
      ]);
    },
  );

  it('resolves a long alias chain once across repeated registrations and skips single-argument Map reads', () => {
    const n = 96;
    const aliases = [
      "const P0 = '/scale';",
      ...Array.from({ length: n - 1 }, (_, i) => `const P${i + 1} = P${i};`),
    ].join('\n');
    const calls = Array.from({ length: n }, () => `app.get(P${n - 1}, h);`).join('\n');
    expect(
      urls(`import express from 'express'; const app = express(); ${aliases}\n${calls}`),
    ).toEqual(Array<string>(n).fill('GET /scale'));
    const store = facts("const store = new Map(); const KEY = '/key'; store.get(KEY);");
    expect(store.calls.map(({ paths }) => paths)).toEqual([null]);
  });

  it('folds constant paths through route builders, mounts and one helper call', () => {
    const result = resolve({
      'server.ts': `
      import express from 'express';
      import { mount } from './helper';
      const API = '/api';
      const BOOKS = API + '/books';
      const app = express();
      const books = express.Router();
      books.route('/:id').get(handler);
      app.use(BOOKS, books);
      app.route(\`\${API}/authors\`).get(handler).post(handler);
      mount(app, \`\${API}/health\`);`,
      'helper.ts': `
      export function mount(app, routePath) { app.get(routePath, handler); }`,
    });
    expect(
      composeFrameworkRoutePaths(result)
        .map((route) => `${route.httpMethod} ${route.routePath}`)
        .sort(),
    ).toEqual(['GET /api/authors', 'GET /api/books/:id', 'GET /api/health', 'POST /api/authors']);
  });

  it.each([
    ['a shadowing local', `const P = '/top'; function f() { const P = '/local'; app.get(P, h); }`],
    ['a shadowing parameter', `const P = '/top'; function f(P) { app.get(P, h); }`],
    ['a let binding', `let P = '/let'; app.get(P, h);`],
    ['a reassigned var', `var P = '/var'; P = '/other'; app.get(P, h);`],
    ['a function-local const', `function f() { const P = '/local'; app.get(P, h); }`],
    ['an imported constant', `import { P } from './paths'; app.get(P, h);`],
    ['a written table member', `const T = { A: '/a' }; T.A = '/b'; app.get(T.A, h);`],
    ['a deleted table member', `const T = { A: '/a' }; delete T.A; app.get(T.A, h);`],
    [
      'a table written through an alias',
      `const T = { A: '/a' }; const alias = T; alias.A = '/b'; app.get(T.A, h);`,
    ],
    [
      'a table passed to a call',
      `const T = { A: '/a' }; Object.assign(T, { A: '/b' }); app.get(T.A, h);`,
    ],
    [
      'a table in a shorthand property',
      `const T = { A: '/a' }; const o = { T }; o.T.A = '/b'; app.get(T.A, h);`,
    ],
    [
      'a sub-table written through an alias',
      `const T = { N: { A: '/a' } }; const n = T.N; n.A = '/b'; app.get(T.N.A, h);`,
    ],
    [
      'a table read by subscript elsewhere',
      `const T = { A: '/a' }; const k = 'A'; T[k] = '/b'; app.get(T.A, h);`,
    ],
    ['an exported table', `export const T = { A: '/a' } as const; app.get(T.A, h);`],
    ['a table exported by specifier', `const T = { A: '/a' }; export { T }; app.get(T.A, h);`],
    ['a table exported as default', `const T = { A: '/a' }; export default T; app.get(T.A, h);`],
    [
      'a table on module.exports',
      `const T = { A: '/a' }; module.exports = { T }; app.get(T.A, h);`,
    ],
    [
      'a non-string const in a template',
      `const P = '/p'; const S = other; app.get(\`\${P}/\${S}\`, h);`,
    ],
    [
      'a getter overriding a literal',
      `const T = { A: '/stale', get A() { return '/actual'; } }; app.get(T.A, h);`,
    ],
    [
      'a nested getter',
      `const T = { N: { A: '/stale', get A() { return '/actual'; } } }; app.get(T.N.A, h);`,
    ],
    ['a setter', `const T = { A: '/a', set B(v) {} }; app.get(T.A, h);`],
    ['a method', `const T = { A: '/a', toString() { return '/x'; } }; app.get(T.A, h);`],
    ['a spread', `const T = { A: '/a', ...OVERRIDES }; app.get(T.A, h);`],
    ['a computed key', `const T = { A: '/stale', ['A']: '/actual' }; app.get(T.A, h);`],
    ['a repeated key', `const T = { A: '/first', 'A': '/second' }; app.get(T.A, h);`],
    ['a __proto__ entry', `const T = { __proto__: BASE, A: '/a' }; app.get(T.A, h);`],
    ['a for-of target', `const T = { A: '/a' }; for (T.A of ['/b']) {} app.get(T.A, h);`],
    ['a for-in target', `const T = { A: '/a' }; for (T.A in { '/b': 1 }) {} app.get(T.A, h);`],
    ['an array destructuring target', `const T = { A: '/a' }; [T.A] = ['/b']; app.get(T.A, h);`],
    [
      'an object destructuring target',
      `const T = { A: '/a' }; ({ x: T.A } = { x: '/b' }); app.get(T.A, h);`,
    ],
    [
      'a nested destructuring target',
      `const T = { A: '/a' }; ({ o: [T.A] } = { o: ['/b'] }); app.get(T.A, h);`,
    ],
    [
      'a destructuring default target',
      `const T = { A: '/a' }; [T.A = '/d'] = []; app.get(T.A, h);`,
    ],
    ['a rest target', `const T = { A: '/a' }; [...T.A] = ['/b']; app.get(T.A, h);`],
    [
      'a destructuring for-of target',
      `const T = { A: '/a' }; for ([T.A] of [['/b']]) {} app.get(T.A, h);`,
    ],
    ['a parenthesized target', `const T = { A: '/a' }; (T.A) = '/b'; app.get(T.A, h);`],
    ['a TS-wrapped target', `const T = { A: '/a' }; (T.A as string) = '/b'; app.get(T.A, h);`],
    ['a compound assignment', `const T = { A: '/a' }; T.A += '/b'; app.get(T.A, h);`],
    [
      'a const derived from a written table',
      `const T = { A: '/a' }; T.A = '/b'; const P = T.A; app.get(P, h);`,
    ],
    [
      'a two-hop derivation from a written table',
      `const T = { A: '/a' }; T.A = '/b'; const Q = T.A; const P = Q + '/x'; app.get(P, h);`,
    ],
    [
      'a template derived from a written table',
      `const T = { A: '/a' }; T.A = '/b'; const P = ${'`'}${'$'}{T.A}/x${'`'}; app.get(P, h);`,
    ],
    [
      'a const derived from an exported table',
      `export const T = { A: '/a' }; const P = T.A; app.get(P, h);`,
    ],
    [
      'a const derived from a getter table',
      `const T = { A: '/s', get A() { return '/x'; } }; const P = T.A; app.get(P, h);`,
    ],
    [
      'a const derived from an aliased table',
      `const T = { A: '/a' }; const U = T; U.A = '/b'; const P = T.A; app.get(P, h);`,
    ],
    [
      'a const derived from a reassigned let',
      `let B = '/old'; B = '/new'; const P = B; app.get(P, h);`,
    ],
    [
      'a const derived from a let in a concat',
      `let B = '/old'; B = '/new'; const P = B + '/x'; app.get(P, h);`,
    ],
    [
      'a two-hop derivation from a let',
      `let B = '/old'; B = '/new'; const Q = B; const P = Q; app.get(P, h);`,
    ],
    [
      'a const derived from a var',
      `var B = '/old'; B = '/new'; const P = ${'`'}${'$'}{B}/x${'`'}; app.get(P, h);`,
    ],
    [
      'a const derived from an import',
      `import { B } from './b'; const P = B + '/x'; app.get(P, h);`,
    ],
    ['a const derived from an undeclared global', `const P = GLOBAL_BASE + '/x'; app.get(P, h);`],
    ['a subscript', `const T = { A: '/a' }; app.get(T['A'], h);`],
    ['a call', `const P = '/p'; app.get(build(P), h);`],
    ['a call in a template', `const P = '/p'; app.get(\`\${P}/\${id()}\`, h);`],
    ['a runtime term in a template', `const P = '/p'; app.get(\`\${P}/\${slug}\`, h);`],
    ['a relative constant', `const P = 'relative'; app.get(P, h);`],
    ['an undeclared name', `app.get(UNDECLARED, h);`],
  ])('leaves a constant path unknown through %s', (_label, body) => {
    expect(urls(`import express from 'express'; const app = express(); ${body}`)).toEqual([]);
  });

  // GitNexus's own server registers through helpers that receive the app and,
  // for SSE progress, the path (#3487): one call-site hop, never two.
  it('forwards a proven receiver and literal path through one helper call', () => {
    const result = resolve({
      'sse.ts': `
      import type express from 'express';
      export const mountSSEProgress = (app: express.Express, routePath: string, jm: unknown) => {
        app.get(routePath, (req, res) => {});
      };`,
      'mcp.ts': `
      export async function mountMCPEndpoints(app, backend) {
        app.all('/api/mcp', handler);
        app.use('/api/mcp', auth);
        return () => {};
      }`,
      'server.ts': `
      import express from 'express';
      import { mountSSEProgress } from './sse';
      import { mountMCPEndpoints } from './mcp';
      export const registerWebUI = (app: express.Express, dir: string | null): void => {
        app.get('/', handler);
      };
      const app = express();
      const cleanup = await mountMCPEndpoints(app, backend);
      mountSSEProgress(app, '/api/analyze/:jobId/progress', jobs);
      mountSSEProgress(app, '/api/embed/:jobId/progress', jobs);
      registerWebUI(app, null);`,
    });
    expect(
      result.registrations
        .map(({ route }) => `${route.httpMethod} ${route.routePath} ${route.filePath}`)
        .sort(),
    ).toEqual([
      '* /api/mcp mcp.ts',
      'GET / server.ts',
      'GET /api/analyze/:jobId/progress sse.ts',
      'GET /api/embed/:jobId/progress sse.ts',
    ]);
  });

  it('follows a helper exported under another name', () => {
    const result = resolve({
      'routes.ts': `function mountRoutes(app) { app.get('/api/renamed', handler); }
      export { mountRoutes as setup };`,
      'server.ts': `import express from 'express';
      import { setup } from './routes';
      setup(express());`,
    });
    expect(
      result.registrations.map(
        ({ route }) => `${route.httpMethod} ${route.routePath} ${route.filePath}`,
      ),
    ).toEqual(['GET /api/renamed routes.ts']);
  });

  it('follows a helper called through an aliased import', () => {
    const result = resolve({
      'sse.ts': `export const mountSSEProgress = (app, routePath) => { app.get(routePath, handler); };`,
      'server.ts': `import express from 'express';
      import { mountSSEProgress as mountProgress } from './sse';
      const app = express();
      mountProgress(app, '/api/progress');`,
    });
    expect(
      result.registrations.map(
        ({ route }) => `${route.httpMethod} ${route.routePath} ${route.filePath}`,
      ),
    ).toEqual(['GET /api/progress sse.ts']);
  });

  it('declines forwarding through two hops, unproven arguments, and reassigned parameters', () => {
    expect(
      urls(`
      import express from 'express';
      function inner(app) { app.get('/two-hop', handler); }
      function outer(app) { inner(app); }
      outer(express());
      function unproven(app) { app.get('/unproven', handler); }
      unproven(storage);
      function reassigned(app) { app = storage; app.get('/reassigned', handler); }
      reassigned(express());
      function runtime(app, path) { app.get(path, handler); }
      runtime(express(), runtimePath);
      function direct(app, path) { app.post(path, handler); }
      direct(express(), '/direct');
    `),
    ).toEqual(['POST /direct']);
  });

  it('invalidates a module binding written by a constructor assignment in a closure', () => {
    expect(
      urls(`import express from 'express';
      let app = express(); function replace() { app = new Map(); }
      app.get('/let-closure', handler);`),
    ).toEqual([]);
  });

  it.each([
    ['a default expression', '[target = app] = values;', ['GET /retained']],
    ['a computed key', '({ [app]: target } = values);', ['GET /retained']],
    ['a destructured property write', '({ get: app.get } = values);', []],
  ])('invalidates only assignment targets in %s', (_shape, write, expected) => {
    expect(
      urls(`import express from 'express'; const app = express(); let target;
      ${write} app.get('/retained', handler);`),
    ).toEqual(expected);
  });

  it.each([
    ['parenthesized', '(app) = new Map();'],
    ['asserted', '(app as unknown) = new Map();'],
    ['angle-bracket asserted', '(<any>app) = new Map();'],
    ['non-null asserted', 'app! = new Map();'],
  ])('invalidates a wrapped assignment target: %s', (_shape, write) => {
    expect(
      urls(`import express from 'express'; let app = express();
      ${write} app.get('/not-http', handler);`),
    ).toEqual([]);
  });

  it.each([
    ['initialized var', 'app', 'var app = storage;', []],
    ['initialized var with another default', 'app, other = 1', 'var app = storage;', []],
    ['uninitialized var', 'app', 'var app;', ['GET /forwarded']],
    [
      'nested parameter write',
      'app',
      'function inner(app) { app = new Map(); }',
      ['GET /forwarded'],
    ],
    // A parameter expression gives the body its own variable environment, which
    // the scope model collapses, so inference declines a parameter that a body
    // `var` redeclares (the documented boundary); runtime would keep its value.
    ['nested destructuring default', 'app, { value = 1 }', 'var app;', []],
    ['computed pattern key', 'app, { [key]: value }', 'var app;', []],
    ['rest parameter alone', 'app, ...rest', 'var app;', ['GET /forwarded']],
    ['loop var over the parameter', 'app', 'for (var app of values) {}', []],
    ['body function overwrites parameter', 'app', 'function app() {}', []],
    ['body function with default', 'app, other = 1', 'function app() {}', []],
    [
      'nested body declaration',
      'app, other = 1',
      'function inner() { var app = storage; }',
      ['GET /forwarded'],
    ],
  ])('uses binding identity for helper forwarding: %s', (_shape, parameters, body, expected) => {
    expect(
      urls(`import express from 'express';
      function mount(${parameters}) { ${body} app.get('/forwarded', handler); }
      mount(express());`),
    ).toEqual(expected);
  });

  it.each([
    {
      shape: 'a literal mount path forwarded to a helper',
      calls: `function mountApi(prefix) { app.use(prefix, router); }
      mountApi('/api');`,
      routes: ['GET /api/users'],
    },
    {
      shape: 'a runtime mount path forwarded to a helper',
      calls: `function mountApi(prefix) { app.use(prefix, router); }
      mountApi(process.env.API_PREFIX);`,
      routes: [],
    },
    {
      shape: 'a helper whose mount path no call proves',
      calls: 'function mountApi(prefix) { app.use(prefix, router); }',
      routes: [],
    },
    {
      shape: 'a router forwarded as the mounted child',
      calls: `function mountApi(target, child) { target.use('/api', child); }
      mountApi(app, router);`,
      routes: ['GET /api/users'],
    },
    {
      shape: 'a TypeScript this parameter',
      calls: `function wire(this: void, target, prefix) { target.use(prefix, router); }
      wire(app, '/v1');`,
      routes: ['GET /v1/users'],
    },
    {
      shape: 'an argument after a spread',
      calls: `function wire(target, prefix) { target.use(prefix, router); }
      wire(...targets, '/spread');`,
      // Unproven receiver: the router keeps its standalone paths, as without
      // any helper, rather than borrowing '/spread' from the wrong position.
      routes: ['GET /users'],
    },
    {
      shape: 'a parameter reassigned in a nested closure',
      calls: `function wire(target) { const swap = () => { target = other; }; swap(); target.use('/api', router); }
      wire(app);`,
      routes: ['GET /users'],
    },
    {
      shape: 'a helper forwarding only its mounted child',
      calls: `function mountChild(child) { app.use('/api', child); }
      mountChild(router);`,
      routes: ['GET /api/users'],
    },
    {
      shape: 'a parameter reassigned by destructuring',
      calls: `function wire(target) { [target] = [other]; target.use('/api', router); }
      wire(app);`,
      routes: ['GET /users'],
    },
    {
      shape: 'a write to a same-named local in a nested block',
      calls: `function wire(target) { { let target; target = other; } target.use('/api', router); }
      wire(app);`,
      routes: ['GET /api/users'],
    },
    {
      shape: 'a property write on another function',
      calls: `function Button() {} Button.displayName = 'Button';
      function mountApi(prefix) { app.use(prefix, router); }
      mountApi('/api');`,
      routes: ['GET /api/users'],
    },
  ])('composes mounts through helper parameters: $shape', ({ calls, routes }) => {
    const result = resolve({
      'server.ts': `import express from 'express';
      const app = express(); const router = express.Router();
      router.get('/users', handler);
      ${calls}`,
    });
    expect(
      composeFrameworkRoutePaths(result).map((route) => `${route.httpMethod} ${route.routePath}`),
    ).toEqual(routes);
  });

  it('does not lend later allocations to calls in a temporal dead zone', () => {
    expect(
      urls(`
      import express from 'express';
      api.get('/before', h); const api = express();
      const router = express.Router();
      { router.get('/block-before', h); const router = storage; }
      function install() { later.get('/closure', h); }
      const later = express.Router();
      api.get('/after', h);
    `),
    ).toEqual(['GET /closure', 'GET /after']);
  });

  // Node decides each row (Express 5.3.0, each module evaluated): a `const`, `let` or `class` read
  // at module level before its declaration throws a ReferenceError, so the registration never
  // happens and the call chained after it never runs. A read inside a function that is called
  // later is fine, a `var` reads `undefined` (Express registers a route no request reaches and
  // goes on), and a function declaration is hoisted.
  describe('a route path read before the lexical declaration that holds it', () => {
    const header = `import express from 'express'; const app = express(); const h = () => {};`;
    it.each([
      ['const', `app.get(P, h).get('/chain', h); const P = '/x';`, []],
      ['let', `app.get(P, h).get('/chain', h); let P = '/x';`, []],
      ['class', `app.get(P, h).get('/chain', h); class P {}`, []],
      ['const in a template', 'app.get(`${P}/y`, h).get("/chain", h); const P = "/x";', []],
      ['const in a concatenation', `app.get(P + '/y', h).get('/chain', h); const P = '/x';`, []],
      ['const in a block', `{ app.get(P, h).get('/chain', h); const P = '/x'; }`, []],
      ['const, registration alone', `app.get(P, h); const P = '/x';`, []],
      [
        'const in a function declared before it',
        `function install() { app.get(P, h).get('/chain', h); } const P = '/x';`,
        ['GET /chain', 'GET /x'],
      ],
      [
        'const declared first',
        `const P = '/x'; app.get(P, h).get('/chain', h);`,
        ['GET /chain', 'GET /x'],
      ],
      ['exported const', `app.get(P, h).get('/chain', h); export const P = '/x';`, []],
      ['exported var', `app.get(P, h).get('/chain', h); export var P = '/x';`, ['GET /chain']],
      ['var', `app.get(P, h).get('/chain', h); var P = '/x';`, ['GET /chain']],
      [
        'function declaration',
        `app.get(P(), h).get('/chain', h); function P() { return '/x'; }`,
        ['GET /chain'],
      ],
    ])('%s', (_kind, body, expected) => {
      expect(urls(`${header} ${body}`)).toEqual(expected);
    });

    // Each row below was compiled with the repository's TypeScript (`tsc --ignoreConfig`, default
    // options, and again with `--isolatedModules` and `--preserveConstEnums`) and run in Node 22
    // against Express 5.3.0. A regular `enum` and a `namespace` compile to a `var` and a function
    // that fills it, so a member read earlier throws a TypeError (all three settings) and the
    // registration never happens. A `const enum` is inlined by default and with
    // `--preserveConstEnums`, so the read runs; under `--isolatedModules` it throws a TypeError.
    // A `declare` emits nothing: the read throws a ReferenceError unless the runtime supplies the
    // name. The tool reads no compiler options, so a const enum or a declared name read earlier
    // gives no path and keeps the chain.
    it.each([
      ['enum', `app.get(E.X, h).get('/chain', h); enum E { X = '/x' }`, []],
      ['exported enum', `app.get(E.X, h).get('/chain', h); export enum E { X = '/x' }`, []],
      ['namespace', `app.get(N.X, h).get('/chain', h); namespace N { export const X = '/x'; }`, []],
      ['class static member', `app.get(C.X, h).get('/chain', h); class C { static X = '/x'; }`, []],
      ['const enum', `app.get(E.X, h).get('/chain', h); const enum E { X = '/x' }`, ['GET /chain']],
      [
        'exported const enum',
        `app.get(E.X, h).get('/chain', h); export const enum E { X = '/x' }`,
        ['GET /chain'],
      ],
      [
        'const enum with a computed member',
        `app.get(E.Y, h).get('/chain', h); const enum E { X = '/x', Y = X }`,
        ['GET /chain'],
      ],
      [
        'declared enum',
        `app.get(E.X, h).get('/chain', h); declare enum E { X = '/x' }`,
        ['GET /chain'],
      ],
      [
        'declared const enum',
        `app.get(E.X, h).get('/chain', h); declare const enum E { X = '/x' }`,
        ['GET /chain'],
      ],
      [
        'declared namespace',
        `app.get(N.X, h).get('/chain', h); declare namespace N { const X = '/x'; }`,
        ['GET /chain'],
      ],
      // Declared first, every setting runs the read: the member folds.
      [
        'enum declared first',
        `enum E { X = '/x' } app.get(E.X, h).get('/chain', h);`,
        ['GET /chain', 'GET /x'],
      ],
      [
        'const enum declared first',
        `const enum E { X = '/x' } app.get(E.X, h).get('/chain', h);`,
        ['GET /chain', 'GET /x'],
      ],
      [
        'enum member beside a numeric one',
        `enum E { N = 1, X = '/x' } app.get(E.X, h).get('/chain', h);`,
        ['GET /chain', 'GET /x'],
      ],
      [
        'const enum in a block, read before',
        "{ app.get(E.X, h).get('/chain', h); const enum E { X = '/x' } }",
        ['GET /chain'],
      ],
      [
        'const enum in a block, declared first',
        "{ const enum E { X = '/x' } app.get(E.X, h).get('/chain', h); }",
        ['GET /chain'],
      ],
      [
        'const enum in a function',
        "function f() { const enum E { X = '/x' } app.get(E.X, h).get('/chain', h); } f();",
        ['GET /chain'],
      ],
      [
        'enum member named constructor',
        "enum E { constructor = '/c' } app.get(E.constructor, h).get('/chain', h);",
        ['GET /chain', 'GET /c'],
      ],
      [
        'enum read at the inherited constructor',
        "enum E { X = '/x' } app.get(E.constructor, h).get('/chain', h);",
        ['GET /chain'],
      ],
      [
        'table member named constructor',
        "const T = { constructor: '/c' }; app.get(T.constructor, h).get('/chain', h);",
        ['GET /chain', 'GET /c'],
      ],
      [
        'table read at the inherited constructor',
        "const T = { a: '/a' }; app.get(T.constructor, h).get('/chain', h);",
        ['GET /chain'],
      ],
      [
        'enum member named toString',
        "enum E { toString = '/c' } app.get(E.toString, h).get('/chain', h);",
        ['GET /chain', 'GET /c'],
      ],
      [
        'enum read at the inherited toString',
        "enum E { X = '/x' } app.get(E.toString, h).get('/chain', h);",
        ['GET /chain'],
      ],
      [
        'table member named toString',
        "const T = { toString: '/c' }; app.get(T.toString, h).get('/chain', h);",
        ['GET /chain', 'GET /c'],
      ],
      [
        'table read at the inherited toString',
        "const T = { a: '/a' }; app.get(T.toString, h).get('/chain', h);",
        ['GET /chain'],
      ],
      [
        'enum member named hasOwnProperty',
        "enum E { hasOwnProperty = '/c' } app.get(E.hasOwnProperty, h).get('/chain', h);",
        ['GET /chain', 'GET /c'],
      ],
      [
        'enum read at the inherited hasOwnProperty',
        "enum E { X = '/x' } app.get(E.hasOwnProperty, h).get('/chain', h);",
        ['GET /chain'],
      ],
      [
        'table member named hasOwnProperty',
        "const T = { hasOwnProperty: '/c' }; app.get(T.hasOwnProperty, h).get('/chain', h);",
        ['GET /chain', 'GET /c'],
      ],
      [
        'table read at the inherited hasOwnProperty',
        "const T = { a: '/a' }; app.get(T.hasOwnProperty, h).get('/chain', h);",
        ['GET /chain'],
      ],
      [
        'enum member named __proto__',
        "enum E { __proto__ = '/x', Y = '/y' } app.get(E.__proto__, h).get('/chain', h);",
        ['GET /chain'],
      ],
      [
        'enum with a member named __proto__, another member read',
        "enum E { __proto__ = '/x', Y = '/y' } app.get(E.Y, h).get('/chain', h);",
        ['GET /chain', 'GET /y'],
      ],
      [
        'const enum member named __proto__',
        "const enum E { __proto__ = '/x' } app.get(E.__proto__, h).get('/chain', h);",
        ['GET /chain'],
      ],
      [
        'table member named __proto__',
        "const T = { __proto__: '/x' }; app.get(T.__proto__, h).get('/chain', h);",
        ['GET /chain'],
      ],
      [
        'enum read as a whole',
        `enum E { X = '/x' } app.get(E.X, h).get('/chain', h); use(E);`,
        ['GET /chain'],
      ],
      [
        'enum member written',
        `enum E { X = '/x' } E.X = '/y'; app.get(E.X, h).get('/chain', h);`,
        ['GET /chain'],
      ],
      [
        'enum member that is not a string',
        `enum E { N = 1 } app.get(E.N, h).get('/chain', h);`,
        ['GET /chain'],
      ],
    ])('%s', (_kind, body, expected) => {
      expect(urls(`${header} ${body}`)).toEqual(expected);
    });

    it.each(['^4.21.2', '^5.3.0'])(
      'ends the chain under the Express declaration %s too',
      async (range) => {
        const manifest = JSON.stringify({ dependencies: { express: range } });
        const source = `${header} app.get(P, h).get('/chain', h); const P = '/x';`;
        expect(await foldedRoutes(manifest, 'server.ts', source)).toEqual([]);
      },
    );

    it('ends a Hono chain as well', () => {
      const source = `import { Hono } from 'hono'; const app = new Hono(); const h = () => {};
        app.get(P, h).get('/chain', h); const P = '/x';`;
      expect(urls(source)).toEqual([]);
    });
  });

  it('keeps directly proven Hono registrations separate from Express builders and mounts', () => {
    const result = resolve({
      'server.ts': `
      import { Hono as Web } from 'hono';
      const api = new Web();
      api.get('/hono', handler); api.route('/builder').get(handler);
      const router = api.route('/assigned'); router.post(handler);
      api.use('/mount', api);
    `,
    });
    expect(result.registrations).toMatchObject([
      { framework: 'hono', route: { routePath: '/hono', decoratorName: 'hono.get' } },
    ]);
    expect(result.registrations).toHaveLength(1);
    expect(result.mounts).toEqual([]);
  });

  it('records literal, root, middleware and unknown mounts without emitting endpoints', () => {
    const result = resolve({
      'server.ts': `
      import express from 'express';
      const app = express(); const router = express.Router();
      function auth() {}
      app.use(['/v1', '/v2'], auth, router, auth);
      app.use(router); app.use(auth, router); app.use(runtimePrefix, auth, router);
      app.use('/array', [auth, [router]]); app.use([auth, router]);
    `,
    });
    expect(result.registrations).toEqual([]);
    expect(result.mounts.map((mount) => mount.prefixes)).toEqual([
      ['/v1', '/v2'],
      [''],
      [''],
      null,
      ['/array'],
      [''],
    ]);
    expect(result.allocations.map((allocation) => allocation.kind).sort()).toEqual([
      'app',
      'router',
    ]);
  });

  it('follows explicit ESM named/default exports and transitive barrels across JS/TS/TSX', () => {
    const result = resolve({
      'router.js': `const { Router } = require('express'); const r = Router(); export { r as users }; export default r;`,
      'barrel.ts': `export { users as endpoints, default } from './router';`,
      'index.ts': `export * from './barrel'; export { default } from './barrel';`,
      'server.tsx': `import byDefault, { endpoints } from './index'; endpoints.get('/named', handler); byDefault.post('/default', handler);`,
    });
    expect(result.registrations.map((registration) => registration.route.routePath)).toEqual([
      '/named',
      '/default',
    ]);
    expect(new Set(result.registrations.map((registration) => registration.receiverId)).size).toBe(
      1,
    );
  });

  it.each([
    [`module.exports = r;`, `const api = require('./router');`],
    [`exports.api = r;`, `const {api} = require('./router');`],
    [`module.exports.api = r;`, `const api = require('./router').api;`],
    [`module.exports = { api: r };`, `const {api} = require('./router');`],
  ])('follows explicit CommonJS exports: %s', (publish, consume) => {
    const result = resolve({
      'router.js': `const express = require('express'); const r = express.Router(); ${publish}`,
      'server.js': `${consume} api.get('/ok', handler);`,
    });
    expect(result.registrations.map((registration) => registration.route.routePath)).toEqual([
      '/ok',
    ]);
  });

  it('does not infer default from a unique named export or accept conflicting stars', () => {
    const result = resolve({
      'one.ts': `import {Router} from 'express'; export const api = Router();`,
      'two.ts': `export const api = storage;`,
      'barrel.ts': `export * from './one'; export * from './two';`,
      'server.ts': `import guessed from './one'; import {api} from './barrel'; guessed.get('/default-guess', handler); api.get('/ambiguous', handler);`,
    });
    expect(result.registrations).toEqual([]);
  });

  it('declines conflicting CJS writes, shadowed module exports, and detached exports aliases', () => {
    const result = resolve({
      'conflict.js': `const r = require('express').Router(); exports.api = r; exports.api = storage;`,
      'shadow.js': `const r = require('express').Router(); function f(module) { module.exports = r; }`,
      'detached.js': `const r = require('express').Router(); module.exports = storage; exports.api = r;`,
      'replaced.js': `const r = require('express').Router(); module.exports.api = r; module.exports = storage;`,
      'computed.js': `const r = require('express').Router(); module.exports = r; module.exports[key] = other;`,
      'server.js': `const e = require('./computed'); e.get('/computed', h); const d = require('./replaced').api; d.get('/replaced', h); const a = require('./conflict').api; a.get('/conflict', h); const b = require('./shadow'); b.get('/shadow', h); const c = require('./detached').api; c.get('/detached', h);`,
    });
    expect(result.registrations).toEqual([]);
  });

  it.each([
    `exports.router = router; delete exports.router;`,
    `exports.router = router; exports.router += 1;`,
    `exports.router = router; exports.router++;`,
    `module.exports.router = router; delete module.exports.router;`,
    `module.exports.router = router; module.exports.router--;`,
    `module.exports = { router }; delete module.exports;`,
    `module.exports = { router, ...overrides };`,
    `module.exports = { router, [key]: replacement };`,
  ])('declines invalidated or dynamically overwritten CommonJS exports: %s', (publish) => {
    const result = resolve({
      'router.js': `const { Router } = require('express'); const router = Router(); ${publish}`,
      'server.js': `const { router } = require('./router'); router.get('/phantom', () => {});`,
    });
    expect(result.registrations).toEqual([]);
  });

  it.each([
    [`exports = {}; exports.router = router;`, `const { router } = require('./router');`],
    [
      `module.exports = router; module.exports.get = replacement;`,
      `const router = require('./router');`,
    ],
  ])('declines detached or mutated CommonJS export values: %s', (publish, consume) => {
    const result = resolve({
      'router.js': `const { Router } = require('express'); const router = Router(); ${publish}`,
      'server.js': `${consume} router.get('/phantom', () => {});`,
    });
    expect(result.registrations).toEqual([]);
  });

  it('declines unresolved stars that could conflict with a proven named export', () => {
    const result = resolve({
      'router.ts': `import {Router} from 'express'; export const api = Router();`,
      'barrel.ts': `export * from './router'; export * from './unavailable';`,
      'server.ts': `import {api} from './barrel'; api.get('/uncertain', h);`,
    });
    expect(result.registrations).toEqual([]);
  });

  it('terminates seedless export cycles but retains an explicit seeded export', () => {
    const result = resolve({
      'one.ts': `export * from './two'; import {Router} from 'express'; export const api = Router();`,
      'two.ts': `export * from './one'; export {missing} from './three';`,
      'three.ts': `export {missing} from './two';`,
      'server.ts': `import {api, missing} from './two'; api.get('/seed', h); missing.get('/cycle', h);`,
    });
    expect(result.registrations.map((registration) => registration.route.routePath)).toEqual([
      '/seed',
    ]);
  });

  it('invalidates imported values when another file writes through an alias', () => {
    const result = resolve({
      'router.ts': `import {Router} from 'express'; export const api = Router(); api.get('/unsafe', h);`,
      'mutation.ts': `import {api as alias} from './router'; alias.get = replacement;`,
    });
    expect(result.registrations).toEqual([]);
  });

  it.each([
    [
      `import {Router} from 'express'; export const api = Router(), other = Router();`,
      `import * as routes from './router';`,
      `import {api, other} from './router';`,
    ],
    [
      `const {Router} = require('express'); exports.api = Router(); exports.other = Router();`,
      `const routes = require('./router');`,
      `const {api, other} = require('./router');`,
    ],
  ])('invalidates Routers mutated through a module object: %#', (publish, namespace, consume) => {
    const result = resolve({
      'router.js': publish,
      'mutation.js': `${namespace} routes.api.get = () => {}; routes.other.post = () => {};`,
      'server.js': `${consume} api.get('/phantom', () => {}); other.post('/also-phantom', () => {});`,
    });
    expect(composeFrameworkRoutePaths(result)).toEqual([]);
  });

  it.each([`app.locals.title = 'demo';`, `app.use = () => {};`, `delete app.use;`])(
    'does not revive local paths when a mount parent is mutated: %s',
    (mutation) => {
      const result = resolve({
        'server.ts': `import express from 'express';
        const app = express(), router = express.Router();
        ${mutation}
        app.use('/api', [router]);
        router.get('/users', () => {});`,
      });
      expect(composeFrameworkRoutePaths(result)).toEqual([]);
    },
  );

  it('preserves an independent valid mount when another parent is mutated', () => {
    const result = resolve({
      'server.ts': `import express from 'express';
        const app = express(), safe = express(), router = express.Router();
        app.locals.title = 'demo';
        app.use('/uncertain', router); safe.use('/safe', router);
        router.get('/users', () => {});`,
    });
    expect(composeFrameworkRoutePaths(result).map((route) => route.routePath)).toEqual([
      '/safe/users',
    ]);
  });

  it.each([false, true])('retains uncertain array mounts alongside safe mount=%s', (safeMount) => {
    const result = resolve({
      'server.ts': `import express from 'express';
        const app = express(), safe = express(), router = express.Router();
        const list = [router]; list.push = other;
        app.use('/api', list);
        ${safeMount ? "safe.use('/safe', router);" : ''}
        router.get('/users', () => {});`,
    });
    expect(composeFrameworkRoutePaths(result).map((route) => route.routePath)).toEqual(
      safeMount ? ['/safe/users'] : [],
    );
  });

  it('does not suppress standalone routes for an unproven mount receiver', () => {
    const result = resolve({
      'server.ts': `import express from 'express';
        const router = express.Router(); storage.use('/unknown', router);
        router.get('/users', () => {});`,
    });
    expect(composeFrameworkRoutePaths(result).map((route) => route.routePath)).toEqual(['/users']);
  });

  it('bounds repeated star-barrel exploration while preserving unrelated routes', () => {
    const sources: Record<string, string> = {
      // Every level publishes `missing`, so only the step budget stops the 2^25 walk.
      'base.ts': `import {Router} from 'express'; export const missing = Router();`,
      'server.ts': `import {missing} from './a24'; import express from 'express'; missing.get('/unknown', h); const app = express(); app.get('/safe', h);`,
    };
    for (let level = 0; level < 25; level++) {
      const exports =
        level === 0
          ? `export * from './base';`
          : `export * from './a${level - 1}'; export * from './b${level - 1}';`;
      sources[`a${level}.ts`] = exports;
      sources[`b${level}.ts`] = exports;
    }
    expect(
      resolve(sources).registrations.map((registration) => registration.route.routePath),
    ).toEqual(['/safe']);
  });

  // #3956 follow-up: star-export lookups use a per-file index, so a barrel's unrelated
  // sources no longer spend the lookup budget or recurse without bound.
  const emptyFacts = (filePath: string, starExports: string[] = []): FrameworkRouteFacts => ({
    filePath,
    bindings: [],
    exports: [],
    starExports,
    invalidBindings: [],
    mutations: [],
    calls: [],
    invocations: [],
  });
  const resolveFacts = (files: FrameworkRouteFacts[]) => {
    const known = new Set(files.map((file) => file.filePath));
    return resolveFrameworkRouteFacts(files, (from, specifier) => {
      const target = `${path.posix.join(path.posix.dirname(from), specifier)}.ts`;
      return known.has(target) ? [target] : [];
    });
  };

  it('resolves a router behind a star barrel wider than the lookup step budget', () => {
    const leaves = Array.from({ length: 10_500 }, (_, index) => emptyFacts(`leaf${index}.ts`));
    const result = resolveFacts([
      facts(
        `import {Router} from 'express'; export const api = Router(); api.get('/items', h);`,
        'router.ts',
      ),
      facts(
        [
          ...leaves.map(({ filePath }) => `export * from './${filePath.slice(0, -3)}';`),
          `export * from './router';`,
        ].join('\n'),
        'barrel.ts',
      ),
      facts(
        `import express from 'express'; import {api} from './barrel'; const app = express(); app.use('/v1', api);`,
        'server.ts',
      ),
      ...leaves,
    ]);
    expect(composeFrameworkRoutePaths(result).map((route) => route.routePath)).toEqual([
      '/v1/items',
    ]);
  });

  it('keeps an export-* chain deeper than the resolver explores on the bounded walk', () => {
    const chain = Array.from({ length: 5_000 }, (_, index) =>
      emptyFacts(`c${index}.ts`, index + 1 < 5_000 ? [`./c${index + 1}`] : []),
    );
    const result = resolveFacts([
      facts(
        `import express from 'express'; import {api} from './c0'; const app = express(); app.use('/v1', api); app.get('/safe', h);`,
        'server.ts',
      ),
      ...chain,
    ]);
    expect(composeFrameworkRoutePaths(result).map((route) => route.routePath)).toEqual(['/safe']);
  });

  it('round-trips compact facts through JSON with identical resolved output', () => {
    const file = facts(
      `import express from 'express'; const app = express(); const r = express.Router(); r.get('/x', handler); app.use('/api', r);`,
    );
    const original = resolveFrameworkRouteFacts([file], () => []);
    expect(resolveFrameworkRouteFacts(JSON.parse(JSON.stringify([file])), () => [])).toEqual(
      original,
    );
    expect(JSON.stringify(file)).not.toContain('namedChildren');
  });
});

describe('a route path read from a constant another file declares', () => {
  const SERVER = `import express from 'express'; const app = express();`;
  const served = (sources: Record<string, string>) =>
    composeFrameworkRoutePaths(resolve(sources))
      .map(({ httpMethod, routePath }) => `${httpMethod} ${routePath}`)
      .sort();

  it.each([
    [
      { 'paths.ts': `export const USERS = '/users';` },
      `import {USERS} from './paths'; app.get(USERS, h);`,
    ],
    [
      { 'paths.ts': `export const USERS = '/users';` },
      `import {USERS as U} from './paths'; app.get(U, h);`,
    ],
    [
      { 'paths.ts': `export const USERS = '/users';` },
      `import * as paths from './paths'; app.get(paths.USERS, h);`,
    ],
    [
      { 'paths.ts': `const BASE = ''; export const USERS = \`\${BASE}/users\`;` },
      `import {USERS} from './paths'; app.get(USERS, h);`,
    ],
    [
      { 'paths.ts': `const USERS = '/users'; export { USERS as PATH };` },
      `import {PATH} from './paths'; app.get(PATH, h);`,
    ],
    [
      { 'paths.ts': `const USERS = '/users'; export default USERS;` },
      `import USERS from './paths'; app.get(USERS, h);`,
    ],
    [
      {
        'paths.ts': `export const USERS = '/users';`,
        'barrel.ts': `export { USERS as PATH } from './paths';`,
      },
      `import {PATH} from './barrel'; app.get(PATH, h);`,
    ],
    [
      { 'paths.ts': `export const USERS = '/users';`, 'barrel.ts': `export * from './paths';` },
      `import {USERS} from './barrel'; app.get(USERS, h);`,
    ],
    [
      {
        'paths.js': `export const USERS = '/users';`,
        'log.ts': `import {USERS} from './paths'; console.log(USERS);`,
      },
      `import {USERS} from './paths'; app.get(USERS, h);`,
    ],
    [
      { 'paths.ts': `logger.require('debug'); export const USERS = '/users';` },
      `import {USERS} from './paths'; app.get(USERS, h);`,
    ],
    [
      {
        'paths.ts': `function build(Function) { return new Function(); } export const USERS = '/users';`,
      },
      `import {USERS} from './paths'; app.get(USERS, h);`,
    ],
  ])('registers an imported module-scope const: %j / %s', (declared, registration) => {
    expect(served({ ...declared, 'server.ts': `${SERVER} ${registration}` })).toEqual([
      'GET /users',
    ]);
  });

  it('mounts a router at an imported prefix, and a registration uses an imported route', () => {
    expect(
      served({
        'paths.ts': `export const API = '/api'; export const ITEM = '/items/:id';`,
        'server.ts': `${SERVER} import {API, ITEM} from './paths';
          const router = express.Router(); router.get(ITEM, h); app.use(API, router);`,
      }),
    ).toEqual(['GET /api/items/:id']);
  });

  it('classifies an imported path for the receiving framework, as a same-file constant is', () => {
    const paths = { 'paths.ts': `export const ITEM = '/items/:id?';` };
    expect(
      served({
        ...paths,
        'server.ts': `${SERVER} import {ITEM} from './paths'; app.get(ITEM, h);`,
      }),
    ).toEqual([]);
    expect(
      served({
        ...paths,
        'server.ts': `import {Hono} from 'hono'; import {ITEM} from './paths'; const app = new Hono(); app.get(ITEM, h);`,
      }),
    ).toEqual(['GET /items/:id?']);
  });

  it.each([
    ['an import cycle', { 'paths.ts': `import './server'; export const USERS = '/users';` }],
    [
      'an indirect import cycle',
      {
        'paths.ts': `import { setup } from './setup'; export const USERS = '/users';`,
        'setup.ts': `import './server'; export const setup = 1;`,
      },
    ],
    [
      'an unresolved relative import',
      { 'paths.ts': `import './missing'; export const USERS = '/users';` },
    ],
    ['a dynamic require', { 'paths.ts': `require(name); export const USERS = '/users';` }],
    ['a dynamic import', { 'paths.ts': `import(name); export const USERS = '/users';` }],
    [
      'createRequire',
      { 'paths.ts': `import { createRequire } from 'node:module'; export const USERS = '/users';` },
    ],
    [
      'createRequire through require',
      {
        'paths.ts': `import './setup'; export const USERS = '/users';`,
        'setup.js': `const { createRequire } = require('module'); createRequire(__filename)('./server');`,
      },
    ],
    [
      'module.require of a cycle',
      { 'paths.js': `module.require('./server'); export const USERS = '/users';` },
    ],
    [
      'module.require of an unknown module',
      { 'paths.js': `module.require(name); export const USERS = '/users';` },
    ],
    [
      'a module.require result written',
      {
        'paths.ts': `export const USERS = '/users';`,
        'patch.js': `module.require('./paths').USERS = '/evil';`,
      },
    ],
    [
      'createRequire through import()',
      { 'paths.ts': `import('node:module'); export const USERS = '/users';` },
    ],
    ['eval', { 'paths.ts': `eval(code); export const USERS = '/users';` }],
    ['an export let', { 'paths.ts': `export let USERS = '/users';` }],
    ['a CommonJS module', { 'paths.ts': `const USERS = '/users'; module.exports = { USERS };` }],
    [
      'a CommonJS export alongside',
      { 'paths.ts': `export const USERS = '/users'; exports.extra = 1;` },
    ],
    [
      'conflicting stars',
      {
        'one.ts': `export const USERS = '/users';`,
        'two.ts': `export const USERS = '/people';`,
        'paths.ts': `export * from './one'; export * from './two';`,
      },
    ],
    [
      'a namespace written by another module',
      {
        'paths.js': `export const USERS = '/users';`,
        'patch.js': `import * as ns from './paths'; ns.USERS = '/evil';`,
      },
    ],
    [
      'a namespace handed to a call',
      {
        'paths.ts': `export const USERS = '/users';`,
        'patch.ts': `import * as ns from './paths'; Object.assign(ns, { USERS: '/evil' });`,
      },
    ],
    [
      'a namespace aliased',
      {
        'paths.ts': `export const USERS = '/users';`,
        'patch.ts': `import * as ns from './paths'; const alias = ns; mutate(alias);`,
      },
    ],
    [
      'a required module handed to a call',
      { 'paths.ts': `export const USERS = '/users';`, 'patch.js': `patch(require('./paths'));` },
    ],
    [
      'a required module written',
      {
        'paths.ts': `export const USERS = '/users';`,
        'patch.js': `require('./paths').USERS = '/evil';`,
      },
    ],
    [
      'a barrel whose namespace escapes',
      {
        'one.ts': `export const USERS = '/users';`,
        'paths.ts': `export * from './one';`,
        'patch.ts': `import * as ns from './paths'; Object.assign(ns, { USERS: '/evil' });`,
      },
    ],
  ])('withholds an imported path behind %s', (_, declared) => {
    expect(
      served({
        ...declared,
        'server.ts': `${SERVER} import {USERS} from './paths'; app.get(USERS, h);`,
      }),
    ).toEqual([]);
  });

  it.each([
    `const {USERS} = require('./paths'); app.get(USERS, h);`,
    `const paths = require('./paths'); app.get(paths.USERS, h);`,
    `function mount(USERS) { app.get(USERS, h); } import {USERS} from './paths';`,
    `import type {USERS} from './paths'; app.get(USERS, h);`,
  ])('reads only an ES import of the constant at the registration: %s', (registration) => {
    expect(
      served({
        'paths.ts': `export const USERS = '/users';`,
        'server.ts': `${SERVER} ${registration}`,
      }),
    ).toEqual([]);
  });

  it('agrees on one constant star-exported through two barrels, settled along both', () => {
    const diamond = {
      'paths.ts': `export const USERS = '/users';`,
      'left.ts': `export * from './paths';`,
      'right.ts': `export { USERS } from './paths';`,
      'barrel.ts': `export * from './left'; export * from './right';`,
    };
    const server = `${SERVER} import {USERS} from './barrel'; app.get(USERS, h);`;
    expect(served({ ...diamond, 'server.ts': server })).toEqual(['GET /users']);
    // Either barrel's namespace escaping is enough to withhold it.
    expect(
      served({
        ...diamond,
        'patch.ts': `import * as ns from './right'; Object.assign(ns, { USERS: '/evil' });`,
        'server.ts': server,
      }),
    ).toEqual([]);
  });

  it.each([
    `import { ns } from './reexport'; ns.USERS = '/evil';`,
    `import { ns } from './reexport'; Object.assign(ns, { USERS: '/evil' });`,
  ])('withholds a path whose namespace is re-exported and then rewritten: %s', (patch) => {
    expect(
      served({
        'paths.js': `export const USERS = '/users';`,
        'reexport.ts': `import * as ns from './paths'; export { ns };`,
        'patch.js': patch,
        'server.ts': `${SERVER} import {USERS} from './paths'; app.get(USERS, h);`,
      }),
    ).toEqual([]);
  });

  it('keeps a type-only re-export as a module load, as verbatimModuleSyntax emits it', () => {
    // `export { type T } from './server'` compiles to `export {} from './server'` under
    // verbatimModuleSyntax, which still loads the importer: an import cycle.
    expect(
      served({
        'paths.ts': `export { type Server } from './server'; export const USERS = '/users';`,
        'server.ts': `${SERVER} import {USERS} from './paths'; app.get(USERS, h); export type Server = 1;`,
      }),
    ).toEqual([]);
  });

  it('reads an imported path inside a helper whose receiver is forwarded from its call site', () => {
    expect(
      served({
        'paths.ts': `export const USERS = '/users';`,
        'server.ts': `${SERVER} import {USERS} from './paths';
          function mount(target) { target.get(USERS, h); } mount(app);`,
      }),
    ).toEqual(['GET /users']);
  });

  it.each([
    [
      'a file in an import cycle the server is not part of',
      {
        'paths.ts': `import './barrel'; export const USERS = '/users';`,
        'barrel.ts': `export * from './paths';`,
      },
      './barrel',
    ],
    [
      'a default export rewritten through require',
      {
        'paths.ts': `export const USERS = '/users'; export default USERS;`,
        'patch.js': `require('./paths').USERS = '/evil';`,
      },
      './paths',
    ],
    ['a var declaration', { 'paths.ts': `var USERS = '/users'; export { USERS };` }, './paths'],
    [
      'a const that copies a let',
      { 'paths.ts': `let BASE = '/users'; export const USERS = BASE;` },
      './paths',
    ],
    [
      'two constants of one path star-exported together',
      {
        'paths.ts': `export const BASE = '/users';`,
        'one.ts': `import { BASE } from './paths'; export const USERS = BASE;`,
        'two.ts': `import { BASE } from './paths'; export const USERS = BASE;`,
        'barrel.ts': `export * from './one'; export * from './two';`,
      },
      './barrel',
    ],
    [
      'Object.assign on exports',
      { 'paths.js': `export const USERS = '/users'; Object.assign(exports, { other: 1 });` },
      './paths',
    ],
    [
      "module['require'] of the server",
      { 'paths.js': `module['require']('./server'); export const USERS = '/users';` },
      './paths',
    ],
  ])('withholds an imported path behind %s', (_, declared, from) => {
    expect(
      served({
        ...declared,
        'server.ts': `${SERVER} import {USERS} from '${from}'; app.get(USERS, h);`,
      }),
    ).toEqual([]);
  });

  it('withholds a path read in a function an import cycle can call before the import ran', () => {
    expect(
      served({
        'paths.ts': `export const USERS = '/users';`,
        'early.ts': `import { mount } from './server'; mount();`,
        'server.ts': `${SERVER} import './early'; import {USERS} from './paths';
          export function mount() { app.get(USERS, h); }`,
      }),
    ).toEqual([]);
  });

  it('does not read a name another spelling of it may shadow', () => {
    expect(
      served({
        'paths.ts': `export const USERS = '/users';`,
        'server.ts': `${SERVER} import {USERS} from './paths';
          function mount(\\u0055SERS) { app.get(USERS, h); } mount('/other');`,
      }),
    ).not.toContain('GET /users');
  });

  it('ends a chain after an imported path Express 5 throws on', () => {
    expect(
      served({
        'paths.ts': `export const OPTIONAL = '/:id?';`,
        'server.ts': `${SERVER} import {OPTIONAL} from './paths';
          app.get(OPTIONAL, h).get('/after', h); app.get('/before', h);`,
      }),
    ).toEqual(['GET /before']);
  });

  it('mounts a required router whose module also default-exports a path', () => {
    expect(
      served({
        'routes.js': `const { Router } = require('express'); const router = Router();
          router.get('/users', h); const P = '/v1'; export default P; export { router };`,
        'server.js': `${SERVER} const { router } = require('./routes'); app.use('/api', router);`,
      }),
    ).toEqual(['GET /api/users']);
  });

  it('withholds a router an array mutation removed, with a path in the array', () => {
    expect(
      served({
        'server.ts': `${SERVER} const router = express.Router(); router.get('/users', h);
          const P = '/v1'; const stack = [pass, router, P]; stack.length = 1;
          app.use('/api', stack);`,
      }),
    ).not.toContain('GET /api/users');
  });

  it('withholds a path read by a helper an earlier import calls during the cycle', () => {
    expect(
      served({
        'paths.js': `export const P = '/users';`,
        'early.js': `import { install } from './server'; import express from 'express';
          install(express());`,
        'server.js': `import './early'; import { P } from './paths';
          export function install(app) { app.get(P, h); }`,
      }),
    ).toEqual([]);
  });

  it('withholds a var declared in a block, and a const shadowed by another spelling', () => {
    expect(
      served({
        'paths.ts': `const path = '/users'; if (enabled) { var USERS = path; } export { USERS };`,
        'server.ts': `${SERVER} import {USERS} from './paths'; app.get(USERS, h);`,
      }),
    ).toEqual([]);
    expect(
      served({
        'paths.ts': `export const USERS = '/users';`,
        'server.ts': `${SERVER} import {USERS as U} from './paths';
          { const \\u0055 = '/inner'; app.get(U, h); }`,
      }),
    ).not.toContain('GET /users');
  });

  it('withholds a path the registration file imports from itself before declaring it', () => {
    expect(
      served({
        'server.ts': `${SERVER} import { PATH as P } from './server'; app.get(P, h);
          export const PATH = '/users';`,
      }),
    ).toEqual([]);
  });

  it('reads an imported path in a route builder', () => {
    const paths = { 'paths.ts': `export const USERS = '/users'; export const OPTIONAL = '/:id?';` };
    expect(
      served({
        ...paths,
        'server.ts': `${SERVER} import {USERS, OPTIONAL} from './paths';
          app.route(USERS).get(h).post(h); app.route(OPTIONAL).get(h);`,
      }),
    ).toEqual(['GET /users', 'POST /users']);
    // A top-level builder in a file that is itself in a cycle runs after its imports; one in a
    // function of that file may be called from the cycle first.
    expect(
      served({
        ...paths,
        'early.ts': `import './server';`,
        'server.ts': `${SERVER} import './early'; import {USERS} from './paths';
          app.route(USERS).get(h); export function later() { app.route(USERS).post(h); }`,
      }),
    ).toEqual(['GET /users']);
    // Behind an import cycle, the builder has no path.
    expect(
      served({
        'paths.ts': `import './server'; export const USERS = '/users';`,
        'server.ts': `${SERVER} import {USERS} from './paths'; app.route(USERS).get(h);`,
      }),
    ).toEqual([]);
  });

  it('keeps arrays free of paths, so an array of constants registers no path', () => {
    expect(
      served({
        'paths.ts': `export const USERS = '/users';`,
        'server.ts': `${SERVER} import {USERS} from './paths'; const all = [USERS];
          app.get(all, h); app.get(USERS, h);`,
      }),
    ).toEqual(['GET /users']);
  });

  it('follows each alias of a namespace once, however the aliases fan out', () => {
    const aliases = Array.from(
      { length: 40 },
      (_, index) => `let a${index + 1} = a${index}; a${index + 1} = a${index};`,
    ).join('\n');
    const started = performance.now();
    expect(
      served({
        'paths.ts': `export const USERS = '/users';`,
        'patch.ts': `import * as a0 from './paths'; ${aliases} mutate(a40);`,
        'server.ts': `${SERVER} import {USERS} from './paths'; app.get(USERS, h);`,
      }),
    ).toEqual([]);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('treats an unresolved specifier as unknown only when it may name a repository file', () => {
    const sources = (specifier: string) => ({
      'paths.ts': `import '${specifier}'; export const USERS = '/users';`,
      'server.ts': `${SERVER} import {USERS} from './paths'; app.get(USERS, h);`,
    });
    const aliases: FrameworkModuleClassifier = {
      mayBeLocal: (_, specifier) => specifier.startsWith('@app/'),
      runsCode: () => true,
    };
    expect(composeFrameworkRoutePaths(resolve(sources('lodash'), aliases))).toHaveLength(1);
    expect(composeFrameworkRoutePaths(resolve(sources('@app/setup'), aliases))).toEqual([]);
    // Without a classifier, nothing unresolved is known not to load the repository.
    expect(
      composeFrameworkRoutePaths(
        resolveFrameworkRouteFacts(
          Object.entries(sources('lodash')).map(([file, source]) => facts(source, file)),
          (_, specifier) => (specifier === './paths' ? ['paths.ts'] : []),
        ),
      ),
    ).toEqual([]);
  });

  it('leaves same-file constants and calls that register nothing unchanged', () => {
    // `use` with only a path mounts nothing, and a verb with only a path has no handler, so
    // neither registers a route whatever the path is.
    expect(
      served({
        'paths.ts': `export const USERS = '/users';`,
        'server.ts': `${SERVER} import {USERS} from './paths'; const LOCAL = '/local';
          app.get(LOCAL, h); app.use(USERS); app.get(USERS);`,
      }),
    ).toEqual(['GET /local']);
  });
});

// The predicate that says which paths Express 5 refuses is proved against the registration itself:
// every path of a generated sample is registered on the installed Express (`createApp().get`), and
// the predicate must say "throws" exactly when the registration throws.
describe('the Express 5 path predicate against the installed registration', () => {
  // xorshift32: three shifts of one 32-bit state, no multiplication that could leave doubles.
  function xorshift32(seed: number): () => number {
    let state = seed >>> 0 || 1;
    return () => {
      state = (state ^ (state << 13)) >>> 0;
      state = (state ^ (state >>> 17)) >>> 0;
      state = (state ^ (state << 5)) >>> 0;
      return state;
    };
  }
  const FRAGMENTS = [
    '/',
    '/',
    '/',
    'a',
    'b',
    'é',
    '\u{1D49C}',
    '1',
    '_',
    '$',
    '-',
    '.',
    ':',
    '*',
    '{',
    '}',
    '(',
    ')',
    '[',
    ']',
    '+',
    '?',
    '!',
    '\\',
    '"',
    ':id',
    ':a',
    ':b',
    ':$x',
    ':é',
    ':\u{1D49C}',
    '*rest',
    '*a',
    ':"q x"',
    '*"w"',
    ':""',
    '{/v}',
    '{:o}',
    '{x}',
    '{}',
    '{{a}}',
    '\\(',
    '\\{',
    '\\:',
    '\\\\',
    '${id}',
    '$',
    '{/a}',
    ':a-',
    '/:a',
    '/*b',
    '/:x?',
    '/(y)',
    '"',
    '\\"',
  ];
  function sample(): string[] {
    const next = xorshift32(0x9e3779b9);
    const paths = new Set<string>();
    for (let n = 0; n < 6_000; n++) {
      const parts = ['/'];
      const length = 1 + (next() % 8);
      for (let i = 0; i < length; i++) parts.push(FRAGMENTS[next() % FRAGMENTS.length]);
      paths.add(parts.join(''));
    }
    // Families the random draw rarely reaches: the number of optional groups (at most 256
    // combinations), nested groups, groups next to parameters, and a trailing backslash.
    for (let groups = 6; groups <= 10; groups++) {
      paths.add(`/x${'{a}'.repeat(groups)}`);
      paths.add(`/${'${a}'.repeat(groups)}`);
      paths.add(`/x${'{/a}'.repeat(groups)}/y`);
    }
    for (const nested of ['{a{b}}', '{a{b{c}}}', '{a{b}{c}}', '{{a}}{{b}}', '{{a}{b}}{{c}{d}}'])
      for (const repeat of [1, 2, 3, 4, 5]) paths.add(`/x${nested.repeat(repeat)}`);
    for (const joined of [
      '/:a{x}:b',
      '/:a{:b}',
      '/:a{/:b}',
      '/{:a}:b',
      '/{:a}{:b}',
      '/:a{b}:c',
      '/:a{}:b',
      '/*a{x}*b',
      '/:a\\',
      '/a\\',
      '/\\',
      '/{a}\\',
      '/:a\\/',
      '/a\\/',
      '/\\/',
      '/:a\\//',
      '/a\\//',
      '/:"a\\',
      '/:"a\\"',
      '/:"a"',
      '/:"a"b',
      '/:"a":"b"',
      '/:"',
      '/:""',
      '/:"\\',
      '/*',
      '/*/',
      '/:',
      '/:1',
      '/\u{1D49C}',
      '/:\u{1D49C}1',
      '/:1\u{1D49C}',
      '/a/:\ud800',
      '/\ud800',
      'items',
      '',
      '{a}',
      '*a',
    ])
      paths.add(joined);
    return [...paths];
  }
  const registrationError = (path: string): Error | null => {
    try {
      createApp().get(path, () => undefined);
      return null;
    } catch (error) {
      return error as Error;
    }
  };
  const paths = sample();
  const outcomes = paths.map((path) => ({ path, error: registrationError(path) }));

  it('says "throws" for exactly the paths whose registration throws', () => {
    const disagreements = outcomes
      .filter(({ path, error }) => expressFiveRejects(path) !== (error !== null))
      .map(({ path, error }) => `${JSON.stringify(path)} ${error?.message.split('\n')[0] ?? 'ok'}`);
    expect(disagreements).toEqual([]);
  });

  // A route path is source text of the scanned repository: the predicate answers for any length,
  // and a path of thousands of nested or sibling groups never overflows its stack.
  it.each([
    ['a chain of 255 nested groups', '/' + '{a'.repeat(255) + '}'.repeat(255), false],
    ['a chain of 256 nested groups', '/' + '{a'.repeat(256) + '}'.repeat(256), true],
    ['8 sibling groups', '/' + '{a}'.repeat(8), false],
    ['9 sibling groups', '/' + '{a}'.repeat(9), true],
    ['5,000 nested groups', '/' + '{a'.repeat(5_000) + '}'.repeat(5_000), true],
    ['50,000 nested groups', '/' + '{a'.repeat(50_000) + '}'.repeat(50_000), true],
    ['50,000 nested groups that never close', '/' + '{a'.repeat(50_000), true],
    ['50,000 sibling groups', '/' + '{a}'.repeat(50_000), true],
    ['100 kB of text', '/' + 'a'.repeat(100_000), false],
  ])('answers for %s as Express does, in bounded time', (_label, path, rejects) => {
    const start = Date.now();
    expect(expressFiveRejects(path)).toBe(rejects);
    expect(Date.now() - start).toBeLessThan(2_000);
    // The installed Express is the judge of the rows it can register.
    expect(registrationError(path) !== null).toBe(rejects);
  });

  it('draws a sample with both outcomes and every throw reason of the parser', () => {
    const rejected = outcomes.filter(({ error }) => error !== null);
    const accepted = outcomes.filter(({ error }) => error === null);
    expect(paths.length).toBeGreaterThan(5_000);
    expect(rejected.length).toBeGreaterThan(1_000);
    expect(accepted.length).toBeGreaterThan(1_000);
    const reasons = new Set(
      rejected.map(
        ({ error }) =>
          /^(Unexpected|Missing parameter name|Missing text before|Too many|Unterminated|)/.exec(
            error?.message ?? '',
          )?.[0] || error?.constructor.name,
      ),
    );
    expect([...reasons].sort(compareCodeUnits)).toEqual([
      'Missing parameter name',
      'Missing text before',
      'Too many',
      'TypeError',
      'Unexpected',
      'Unterminated',
    ]);
    // The accepted side holds groups, quoted names, escapes and non-BMP identifiers.
    for (const shape of [/\{[^}]+\}/, /:"/, /\\./, /[\u{10000}-\u{10FFFF}]/u])
      expect(accepted.some(({ path }) => shape.test(path))).toBe(true);
  });

  it('is what the facts say about a literal and about the same text through a constant', () => {
    const checked = outcomes.filter((_, index) => index % 25 === 0);
    expect(checked.length).toBeGreaterThan(200);
    for (const { path, error } of checked) {
      const literal = facts(
        `import express from 'express'; const app = express(); app.get(${JSON.stringify(path)}, h);`,
      ).calls[0]?.paths;
      const constant = facts(
        `import express from 'express'; const app = express(); const P = ${JSON.stringify(path)}; app.get(P, h);`,
      ).calls[0]?.paths;
      const expressClass = (paths: unknown): string | undefined =>
        Array.isArray(paths) || !paths ? undefined : (paths as { express: string }).express;
      expect([path, expressClass(literal) === 'rejected-literal']).toEqual([path, error !== null]);
      // A constant is only classified when its text starts with a slash.
      if (!path.startsWith('/')) continue;
      expect([
        path,
        ['unverified', 'optional-parameter'].includes(expressClass(constant) ?? ''),
      ]).toEqual([path, error !== null]);
    }
  });
});
