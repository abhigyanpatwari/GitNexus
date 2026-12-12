/**
 * End-to-end coverage of a request URL that opens with a base constant.
 *
 * `test/unit/fetch-url-base.test.ts` pins which path a base holds. This file
 * covers what the graph does with it: `${API_BASE}/users`, with an `API_BASE`
 * that holds `/api`, is linked to the route served at `/api/users`. The URL as
 * written (`/users`) keeps the link it had, because a proxy may drop the
 * prefix: the fixture has a second service that serves a bare path.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GraphRelationship } from 'gitnexus-shared';
import { HttpRouteExtractor } from '../../src/core/group/extractors/http-route-extractor.js';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../src/types/pipeline.js';
import { writeFixtureRepo } from '../helpers/resolution-graph.js';

const SERVER = `const express = require('express');
const app = express();

app.get('/api/users', (req, res) => res.json({ users: [] }));
app.get('/api/orders', (req, res) => res.json({ orders: [] }));
app.get('/api/items', (req, res) => res.json({ items: [] }));
app.get('/api/tags', (req, res) => res.json({ tags: [] }));
app.get('/api/teams', (req, res) => res.json({ teams: [] }));
app.get('/api/reports/:id', (req, res) => res.json({ report: null }));
app.get('/api/v1/users', (req, res) => res.json({ users: [] }));
app.get('/api/v1/twice', (req, res) => res.json({ ok: true }));
app.get('/api/v1/sent-twice', (req, res) => res.json({ ok: true }));
app.get('/api/v1/sent-once', (req, res) => res.json({ ok: true }));
app.get('/api/deep', (req, res) => res.json({ ok: true }));
app.get('/api/audit', (req, res) => res.json({ entries: [] }));
app.post('/api/ext/sync', (req, res) => res.json({ ok: true }));
app.get('/api/invoices', (req, res) => res.json({ invoices: [] }));
app.get('/api/payments', (req, res) => res.json({ payments: [] }));
app.get('/api/credits', (req, res) => res.json({ credits: [] }));
app.get('/api/refunds', (req, res) => res.json({ refunds: [] }));
app.get('/api/diamond', (req, res) => res.json({ ok: true }));
app.get('/api/scoped', (req, res) => res.json({ ok: true }));
app.get('/internal/scoped', (req, res) => res.json({ ok: true }));
app.get('/api/conflict', (req, res) => res.json({ ok: true }));
app.get('/api/mixed', (req, res) => res.json({ ok: true }));
app.get('/api/shadowed', (req, res) => res.json({ ok: true }));
app.get('/api/starred', (req, res) => res.json({ ok: true }));
app.get('/api/loose', (req, res) => res.json({ ok: true }));
app.get('/api/loose-wrapped', (req, res) => res.json({ ok: true }));
app.get('/api/v1/mirror', (req, res) => res.json({ ok: true }));
app.get('/internal/v1/mirror', (req, res) => res.json({ ok: true }));
app.get('/api/v1/retried', (req, res) => res.json({ ok: true }));
app.get('/api/v1/rooted', (req, res) => res.json({ ok: true }));

module.exports = app;
`;

const WORKER = `const express = require('express');
const app = express();

app.post('/ext/sync', (req, res) => res.json({ ok: true }));
app.get('/jobs', (req, res) => res.json({ jobs: [] }));

module.exports = app;
`;

const SOURCES: Record<string, string> = {
  'server/index.js': SERVER,
  'worker/index.js': WORKER,
  'web/jsconfig.json': JSON.stringify({
    compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } },
  }),
  'web/src/constants.js': [
    `export const API_BASE = process.env.API_BASE || '/api';`,
    'export const VERSIONED = `${API_BASE}/v1`;',
    `export const WORKER = 'http://localhost:4000';`,
    `export const PROXY = '/proxy';`,
    '',
  ].join('\n'),
  'web/src/index.js': `export * from './constants';\n`,
  'web/src/default-base.js': `export default '/api';\n`,
  'web/src/default-import.js':
    "import API from './default-base';\nexport const loadTeamsByDefault = () => fetch(`${API}/teams`);\n",
  'web/src/literal.js': `export const loadUsers = () => fetch('/api/users');\n`,
  'web/src/same-file.js':
    "const API = '/api';\nexport const loadOrders = () => fetch(`${API}/orders`);\n",
  'web/src/imported.ts':
    "import { API_BASE } from './constants';\nexport const loadItems = () => fetch(`${API_BASE}/items`);\n",
  'web/src/barrel.js':
    "import { API_BASE } from './index';\nexport const loadTags = () => fetch(`${API_BASE}/tags`);\n",
  'web/src/alias.js':
    "import { API_BASE } from '@/constants';\nexport const loadTeams = () => fetch(`${API_BASE}/teams`);\n",
  'web/src/param.js':
    "import { API_BASE } from './constants';\nexport const loadReport = (id) => fetch(`${API_BASE}/reports/${id}?full=1`);\n",
  'web/src/versioned.js':
    "import { VERSIONED } from './constants';\nexport const loadV1Users = () => fetch(`${VERSIONED}/users`);\n",
  'web/src/sync.js':
    "import { API_BASE } from './constants';\nexport const sync = () => fetch(`${API_BASE}/ext/sync`, { method: 'POST' });\n",
  'web/src/worker.js':
    "import { WORKER } from './constants';\nexport const loadJobs = () => fetch(`${WORKER}/jobs`);\n",
  'web/src/proxy.js':
    "import { PROXY } from './constants';\nexport const loadProxiedJobs = () => fetch(`${PROXY}/jobs`);\n",
  'web/src/wrapper.js': [
    `import { API_BASE } from './constants';`,
    'function getJson(url) {',
    '  return fetch(url).then((res) => res.json());',
    '}',
    'export const loadUsersThroughWrapper = () => getJson(`${API_BASE}/users`);',
    '',
  ].join('\n'),
  'web/src/prefixing-wrapper.js': [
    `const V1 = '/v1';`,
    'function api(path) {',
    `  return fetch('/api' + path);`,
    '}',
    'export const loadV1UsersThroughWrapper = () => api(`${V1}/users`);',
    '',
  ].join('\n'),
  'web/src/wrapper-proxy.js': [
    `import { PROXY } from './constants';`,
    'function getJson(url) {',
    '  return fetch(url).then((res) => res.json());',
    '}',
    'export const loadProxiedJobsThroughWrapper = () => getJson(`${PROXY}/jobs`);',
    '',
  ].join('\n'),
  'web/src/package.js':
    "import { API_BASE } from 'api-config';\nexport const loadFromPackage = () => fetch(`${API_BASE}/users`);\n",
  'web/src/shadowed.js': [
    `import { API_BASE } from './constants';`,
    'export function loadFrom(API_BASE) {',
    '  return fetch(`${API_BASE}/users`);',
    '}',
    '',
  ].join('\n'),
  'web/src/cjs/constants.js': `module.exports = { API_BASE: '/api' };\n`,
  'web/src/cjs/members.js': `exports.API_BASE = process.env.API_BASE || '/api';\n`,
  'web/src/cjs/barrel.js':
    "const { API_BASE } = require('./constants');\nmodule.exports = { API_BASE };\n",
  'web/src/cjs/twice.js': `exports.API_BASE = '/api';\nexports.API_BASE = pickBase();\n`,
  'web/src/cjs/required.js':
    "const { API_BASE } = require('./constants');\nexports.loadInvoices = () => fetch(`${API_BASE}/invoices`);\n",
  'web/src/cjs/imported.js':
    "import { API_BASE } from './members';\nexport const loadPayments = () => fetch(`${API_BASE}/payments`);\n",
  'web/src/cjs/through-barrel.js':
    "const { API_BASE } = require('./barrel');\nexports.loadCredits = () => fetch(`${API_BASE}/credits`);\n",
  'web/src/cjs/assigned-twice.js':
    "const { API_BASE } = require('./twice');\nexports.loadRefunds = () => fetch(`${API_BASE}/refunds`);\n",
  // A namespace member is no export of its module: the star export gives `BASE`.
  'web/src/scoped/base.ts': `export const BASE = '/api';\n`,
  'web/src/scoped/index.ts':
    "export namespace Internal {\n  export const BASE = '/internal';\n}\nexport * from './base';\n",
  'web/src/scoped/client.ts':
    "import { BASE } from './index';\nexport const loadScoped = () => fetch(`${BASE}/scoped`);\n",
  // Two star exports that reach one constant under two of its names.
  'web/src/diamond/constants.js': `export const API_BASE = '/api';\nexport { API_BASE as API };\nexport const OTHER = '/api';\n`,
  'web/src/diamond/a.js': `export { API_BASE as BASE } from './constants';\n`,
  'web/src/diamond/b.js': `export { API as BASE } from './constants';\n`,
  'web/src/diamond/index.js': `export * from './a';\nexport * from './b';\n`,
  'web/src/diamond/client.js':
    "import { BASE } from './index';\nexport const loadDiamond = () => fetch(`${BASE}/diamond`);\n",
  // Two star exports that reach two constants of that module: `BASE` is ambiguous.
  'web/src/diamond/c.js': `export { OTHER as BASE } from './constants';\n`,
  'web/src/diamond/conflict.js': `export * from './a';\nexport * from './c';\n`,
  'web/src/diamond/conflict-client.js':
    "import { BASE } from './conflict';\nexport const loadConflict = () => fetch(`${BASE}/conflict`);\n",
  // A star export that gives the name another meaning: a function, not a base.
  'web/src/diamond/fn.js': `export function BASE() {}\n`,
  'web/src/diamond/mixed.js': `export * from './a';\nexport * from './fn';\n`,
  'web/src/diamond/mixed-client.js':
    "import { BASE } from './mixed';\nexport const loadMixed = () => fetch(`${BASE}/mixed`);\n",
  // A class of the barrel shadows the constant a star export gives the name.
  'web/src/shadow/base.ts': `export const BASE = '/api';\n`,
  'web/src/shadow/index.ts': `export * from './base';\nexport class BASE {}\n`,
  'web/src/shadow/client.ts':
    "import { BASE } from './index';\nexport const loadShadowed = () => fetch(`${BASE}/shadowed`);\n",
  // `export * as BASE` exports a module under the name: it shadows the constant.
  'web/src/star-as/base.js': `export const BASE = '/api';\n`,
  'web/src/star-as/other.js': `export const unrelated = 1;\n`,
  'web/src/star-as/index.js': `export * as BASE from './other';\nexport * from './base';\n`,
  'web/src/star-as/client.js':
    "import { BASE } from './index';\nexport const loadStarred = () => fetch(`${BASE}/starred`);\n",
  // A barrel that forwards only in a branch: it may end without the export.
  'web/src/cjs/loose-barrel.js':
    "const { API_BASE } = require('./constants');\nif (process.env.LEGACY) {\n  exports.API_BASE = API_BASE;\n}\n",
  'web/src/cjs/through-loose.js':
    "const { API_BASE } = require('./loose-barrel');\nexports.loadLoose = () => fetch(`${API_BASE}/loose`);\n",
  // A wrapper is followed through such a forward, as it was before bases.
  'web/src/cjs/http.js':
    'function getJson(url) {\n  return fetch(url).then((res) => res.json());\n}\nmodule.exports = { getJson };\n',
  'web/src/cjs/loose-http.js':
    "const { getJson } = require('./http');\nif (process.env.LEGACY) {\n  exports.getJson = getJson;\n}\n",
  'web/src/cjs/through-loose-http.js':
    "const { getJson } = require('./loose-http');\nexports.loadLooseWrapped = () => getJson('/api/loose-wrapped');\n",
  // A wrapper that sends two requests for each call.
  'web/src/mirror.js': [
    'export function mirror(path) {',
    "  fetch('/internal' + path);",
    "  return fetch('/api' + path);",
    '}',
    '',
  ].join('\n'),
  'web/src/mirror-literal.js':
    "import { mirror } from './mirror';\nexport const mirrorLiteral = () => mirror('/v1/mirror');\n",
  'web/src/mirror-base.js':
    "import { mirror } from './mirror';\nconst V1 = '/v1';\nexport const mirrorUnderBase = () => mirror(`${V1}/mirror`);\n",
  // A wrapper whose two requests reach one route.
  'web/src/retry.js': [
    'export function retrying(url) {',
    '  fetch(url);',
    "  return fetch(url + '?retry=1');",
    '}',
    '',
  ].join('\n'),
  'web/src/retry-literal.js':
    "import { retrying } from './retry';\nexport const retryLiteral = () => retrying('/api/v1/retried');\n",
  'web/src/retry-base.js':
    "import { retrying } from './retry';\nconst V1 = '/api/v1';\nexport const retryUnderBase = () => retrying(`${V1}/retried`);\n",
  // Star exports in a chain, ending in a module that exports a base beside other names.
  'web/src/deep/outer.js': `export * from './inner';\n`,
  'web/src/deep/inner.js': `export * from '../constants';\nexport const OWN = 1;\n`,
  'web/src/deep/client.js':
    "import { API_BASE } from './outer';\nexport const loadDeep = () => fetch(`${API_BASE}/deep`);\n",
  // Two requests to one route: one is read only when the wrapper knows how its
  // URL opens, the other whatever the URL is.
  'web/src/twice.js': [
    'export function twice(url) {',
    "  fetch(url.startsWith('/') ? url : `/${url}`);",
    "  return fetch(url + '?retry=1');",
    '}',
    '',
  ].join('\n'),
  'web/src/twice-literal.js':
    "import { twice } from './twice';\nexport const twiceLiteral = () => twice('/api/v1/twice');\n",
  'web/src/twice-base.js':
    "import { twice } from './twice';\nconst V1 = '/api/v1';\nexport const twiceUnderBase = () => twice(`${V1}/twice`);\n",
  // Two sends of one URL are two requests; one send is one.
  'web/src/sends.js': [
    'export function sendTwice(url) {',
    '  fetch(url);',
    '  fetch(url);',
    '}',
    'export function sendOnce(url) {',
    '  return fetch(url);',
    '}',
    '',
  ].join('\n'),
  'web/src/sent-twice-literal.js':
    "import { sendTwice } from './sends';\nexport const sentTwice = () => sendTwice('/api/v1/sent-twice');\n",
  'web/src/sent-twice-base.js':
    "import { sendTwice } from './sends';\nconst V1 = '/api/v1';\nexport const sentTwiceUnderBase = () => sendTwice(`${V1}/sent-twice`);\n",
  'web/src/sent-once-literal.js':
    "import { sendOnce } from './sends';\nexport const sentOnce = () => sendOnce('/api/v1/sent-once');\n",
  'web/src/sent-once-base.js':
    "import { sendOnce } from './sends';\nconst V1 = '/api/v1';\nexport const sentOnceUnderBase = () => sendOnce(`${V1}/sent-once`);\n",
  // One file: three wrappers called once each send 2 + 2 + 1 requests.
  'web/src/sent-all.js': [
    "import { sendTwice, sendOnce } from './sends';",
    "const V1 = '/api/v1';",
    "export const all = () => { sendTwice('/api/v1/sent-twice'); sendTwice(`${V1}/sent-twice`); sendOnce(`${V1}/sent-once`); };",
    '',
  ].join('\n'),
  // A wrapper that reads its URL only when it knows how the URL opens.
  'web/src/rooted.js': [
    'export function rooted(url) {',
    "  return fetch(url.startsWith('/') ? url : `/${url}`);",
    '}',
    '',
  ].join('\n'),
  'web/src/rooted-base.js':
    "import { rooted } from './rooted';\nconst V1 = '/api/v1';\nexport const rootedUnderBase = () => rooted(`${V1}/rooted`);\n",
  // A dynamic route of the same repository, which any two segments fill.
  'app/api/[tenant]/[scope]/ledger/route.ts':
    'export async function GET() {\n  return Response.json({ ledger: [] });\n}\n',
  // Both request `/api/ledger`: the text of the URL is not the path they reach.
  'web/src/dot-base.js':
    "const API = '/api/v1/..';\nexport const loadLedger = () => fetch(`${API}/ledger`);\n",
  'web/src/dot-request.js':
    "const API = '/api';\nexport const loadLedgerAgain = () => fetch(`${API}/v1/../ledger`);\n",
  'web/src/unproven.js': [
    `import { request } from 'http-client';`,
    `import { API_BASE } from './constants';`,
    'export const loadAudit = () => request(`${API_BASE}/audit`);',
    '',
  ].join('\n'),
};

describe('a request URL that opens with a base constant', () => {
  let repo: string;
  let result: PipelineResult;
  const relationships: GraphRelationship[] = [];

  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-fetch-url-base-'));
    writeFixtureRepo(repo, SOURCES);
    result = await runPipelineFromRepo(repo, () => {}, {});
    result.graph.forEachRelationship((rel) => void relationships.push(rel));
  }, 120_000);

  afterAll(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  /** Files with a FETCHES edge to the route `identity` (`METHOD url`). */
  const consumersOf = (identity: string) =>
    relationships
      .filter((rel) => rel.type === 'FETCHES' && rel.targetId === `Route:${identity}`)
      .map((rel) => String(result.graph.getNode(rel.sourceId)?.properties.filePath))
      .sort();

  /** The routes `file` has a FETCHES edge to. */
  const routesOf = (file: string) =>
    relationships
      .filter(
        (rel) =>
          rel.type === 'FETCHES' &&
          String(result.graph.getNode(rel.sourceId)?.properties.filePath) === file,
      )
      .map((rel) => rel.targetId)
      .sort();

  /** The `base:` fields of the FETCHES edge from `file` to the route `identity`. */
  const basesOf = (file: string, identity: string) =>
    relationships
      .filter(
        (rel) =>
          rel.type === 'FETCHES' &&
          rel.targetId === `Route:${identity}` &&
          String(result.graph.getNode(rel.sourceId)?.properties.filePath) === file,
      )
      .flatMap((rel) => rel.reason.split('|').filter((field) => field.startsWith('base:')));

  /** Files with a FETCHES edge to any route. */
  const linkedFiles = () =>
    relationships
      .filter((rel) => rel.type === 'FETCHES')
      .map((rel) => String(result.graph.getNode(rel.sourceId)?.properties.filePath));

  /** The `fetches:` field of each FETCHES edge that leaves `file`. */
  const fetchCountsOf = (file: string) =>
    relationships
      .filter(
        (rel) =>
          rel.type === 'FETCHES' &&
          String(result.graph.getNode(rel.sourceId)?.properties.filePath) === file,
      )
      .map((rel) => rel.reason.split('|').find((field) => field.startsWith('fetches:')));

  it.each([
    {
      label: 'a constant of the same file',
      route: 'GET /api/orders',
      file: 'web/src/same-file.js',
    },
    { label: 'an imported constant', route: 'GET /api/items', file: 'web/src/imported.ts' },
    { label: 'a constant behind a barrel', route: 'GET /api/tags', file: 'web/src/barrel.js' },
    {
      label: 'a constant behind a chain of star exports',
      route: 'GET /api/deep',
      file: 'web/src/deep/client.js',
    },
    { label: 'a constant behind a path alias', route: 'GET /api/teams', file: 'web/src/alias.js' },
    {
      label: 'a base exported as a default value',
      route: 'GET /api/teams',
      file: 'web/src/default-import.js',
    },
    { label: 'a base before a parameter', route: 'GET /api/reports/:id', file: 'web/src/param.js' },
    {
      label: 'a star export beside a namespace member',
      route: 'GET /api/scoped',
      file: 'web/src/scoped/client.ts',
    },
    {
      label: 'two names of one constant, two barrels',
      route: 'GET /api/diamond',
      file: 'web/src/diamond/client.js',
    },
    {
      label: 'a CommonJS exported object',
      route: 'GET /api/invoices',
      file: 'web/src/cjs/required.js',
    },
    {
      label: 'a CommonJS member, imported',
      route: 'GET /api/payments',
      file: 'web/src/cjs/imported.js',
    },
    {
      label: 'a CommonJS barrel',
      route: 'GET /api/credits',
      file: 'web/src/cjs/through-barrel.js',
    },
    { label: 'a base built on another', route: 'GET /api/v1/users', file: 'web/src/versioned.js' },
  ])('links a request through $label', ({ route, file }) => {
    expect(consumersOf(route)).toContain(file);
  });

  it('links a wrapper call by the URL the wrapper requests', () => {
    expect(consumersOf('GET /api/users')).toEqual(['web/src/literal.js', 'web/src/wrapper.js']);
    // The wrapper prepends `/api` to what it is given: `/v1/users` under its base.
    expect(consumersOf('GET /api/v1/users')).toEqual([
      'web/src/prefixing-wrapper.js',
      'web/src/versioned.js',
    ]);
  });

  it('links the route under the base path and keeps the one the written URL reaches', () => {
    expect(consumersOf('POST /api/ext/sync')).toEqual(['web/src/sync.js']);
    // What `main` linked: a proxy that drops `/api` would serve the request there.
    expect(consumersOf('POST /ext/sync')).toEqual(['web/src/sync.js']);
    // One request with two candidate routes: both edges say so. A request
    // that reaches one route carries no count.
    expect(fetchCountsOf('web/src/sync.js')).toEqual(['fetches:2', 'fetches:2']);
    expect(fetchCountsOf('web/src/imported.ts')).toEqual([undefined]);
    // The edge drawn under the base names it; the edge of the written URL does not.
    expect(basesOf('web/src/sync.js', 'POST /api/ext/sync')).toEqual(['base:API_BASE=/api']);
    expect(basesOf('web/src/sync.js', 'POST /ext/sync')).toEqual([]);
    expect(basesOf('web/src/versioned.js', 'GET /api/v1/users')).toEqual([
      'base:VERSIONED=/api/v1',
    ]);
    expect(basesOf('web/src/literal.js', 'GET /api/users')).toEqual([]);
    // A wrapper call linked under its base names it as a direct request does.
    expect(basesOf('web/src/wrapper.js', 'GET /api/users')).toEqual(['base:API_BASE=/api']);
    expect(basesOf('web/src/prefixing-wrapper.js', 'GET /api/v1/users')).toEqual(['base:V1=/v1']);
    // A proven consumer is not counted a second time as an unverified one.
    for (const identity of ['POST /api/ext/sync', 'POST /ext/sync'])
      expect(
        result.graph.getNode(`Route:${identity}`)?.properties.unverifiedConsumers,
      ).toBeUndefined();
  });

  it('links the URL as written alone when no route is served under the base', () => {
    // `WORKER` is an origin; `PROXY` holds a path nothing in the repository serves.
    expect(consumersOf('GET /jobs')).toEqual([
      'web/src/proxy.js',
      'web/src/worker.js',
      'web/src/wrapper-proxy.js',
    ]);
    for (const file of ['web/src/proxy.js', 'web/src/worker.js', 'web/src/wrapper-proxy.js']) {
      expect(routesOf(file)).toEqual(['Route:GET /jobs']);
      expect(basesOf(file, 'GET /jobs')).toEqual([]);
    }
  });

  it('counts each request of a wrapper that sends two, with a base as without', () => {
    // The wrapper prepends its own prefix: only the path under the base is served.
    const both = ['Route:GET /api/v1/mirror', 'Route:GET /internal/v1/mirror'];
    for (const file of ['web/src/mirror-literal.js', 'web/src/mirror-base.js']) {
      expect(routesOf(file)).toEqual(both);
      expect(fetchCountsOf(file)).toEqual(['fetches:2', 'fetches:2']);
    }
    // Two requests that reach one route are two requests still.
    for (const file of ['web/src/retry-literal.js', 'web/src/retry-base.js']) {
      expect(routesOf(file)).toEqual(['Route:GET /api/v1/retried']);
      expect(fetchCountsOf(file)).toEqual(['fetches:2']);
    }
  });

  it('counts two sends of one URL as two requests, and one send as one, with a base as without', () => {
    for (const file of ['web/src/sent-twice-literal.js', 'web/src/sent-twice-base.js']) {
      expect(routesOf(file)).toEqual(['Route:GET /api/v1/sent-twice']);
      expect(fetchCountsOf(file)).toEqual(['fetches:2']);
    }
    for (const file of ['web/src/sent-once-literal.js', 'web/src/sent-once-base.js']) {
      expect(routesOf(file)).toEqual(['Route:GET /api/v1/sent-once']);
      expect(fetchCountsOf(file)).toEqual([undefined]);
    }
    // Each call counts its own sends: 2 + 2 + 1 requests of one file.
    expect(fetchCountsOf('web/src/sent-all.js')).toEqual(['fetches:5', 'fetches:5']);
  });

  it('counts each request of a wrapper that one reading cannot evaluate', () => {
    // A request the wrapper reads only when it knows how the URL opens does not
    // fold the wrapper's other request into it: two requests, as when the URL is a literal.
    for (const file of ['web/src/twice-literal.js', 'web/src/twice-base.js']) {
      expect(routesOf(file)).toEqual(['Route:GET /api/v1/twice']);
      expect(fetchCountsOf(file)).toEqual(['fetches:2']);
    }
  });

  it('links a wrapper call whose URL the wrapper reads under the base alone', () => {
    // As written, the URL opens with `${V1}` and the wrapper cannot tell
    // whether it opens with a slash: the two readings do not pair up.
    const file = 'web/src/rooted-base.js';
    expect(routesOf(file)).toEqual(['Route:GET /api/v1/rooted']);
    expect(basesOf(file, 'GET /api/v1/rooted')).toEqual(['base:V1=/api/v1']);
    expect(fetchCountsOf(file)).toEqual([undefined]);
  });

  it('does not read a parameter that shadows the import, nor guess a package module', () => {
    expect(linkedFiles()).not.toContain('web/src/shadowed.js');
    // `api-config` is not a file of the repository: its `API_BASE` is unknown.
    expect(linkedFiles()).not.toContain('web/src/package.js');
  });

  it('reads no base from a name two star exports give two constants', () => {
    expect(consumersOf('GET /api/conflict')).toEqual([]);
  });

  it('reads no base from a name that another export of the barrel claims', () => {
    // A function behind the second star export, and a class declared in the barrel.
    expect(consumersOf('GET /api/mixed')).toEqual([]);
    expect(consumersOf('GET /api/shadowed')).toEqual([]);
  });

  it('reads no base from a name `export * as` gives a module', () => {
    expect(consumersOf('GET /api/starred')).toEqual([]);
  });

  it('reads no base through a CommonJS forward made in a branch', () => {
    expect(consumersOf('GET /api/loose')).toEqual([]);
    // The wrapper behind the same kind of forward is still followed.
    expect(consumersOf('GET /api/loose-wrapped')).toEqual(['web/src/cjs/through-loose-http.js']);
  });

  it('reads no base from a member of a namespace', () => {
    expect(consumersOf('GET /internal/scoped')).toEqual([]);
  });

  it('reads the last assignment of a CommonJS export, here a call', () => {
    expect(consumersOf('GET /api/refunds')).toEqual([]);
  });

  it('does not splice a base where a dot segment changes the path requested', () => {
    // Read as text, `/api/v1/../ledger` would fill `[tenant]/[scope]` with `v1/..`.
    expect(linkedFiles()).not.toContain('web/src/dot-base.js');
    expect(linkedFiles()).not.toContain('web/src/dot-request.js');
  });

  it('counts a call that is not proven to send the request under the base path', () => {
    expect(consumersOf('GET /api/audit')).toEqual([]);
    expect(result.graph.getNode('Route:GET /api/audit')?.properties.unverifiedConsumers).toBe(1);
  });
});

describe('one request whose two readings reach one route', () => {
  let repo: string;
  let result: PipelineResult;
  const relationships: GraphRelationship[] = [];

  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-fetch-url-base-catch-all-'));
    const sources: Record<string, string> = {
      // A catch-all serves `/api/status` and `/api/api/status` alike.
      'app/api/[...path]/route.ts':
        'export async function GET() {\n  return Response.json({ ok: true });\n}\n',
      'web/direct.js':
        "const API = '/api';\nexport const loadStatus = () => fetch(`${API}/api/status`);\n",
      'web/twice.js': [
        `const API = '/api';`,
        'export const loadStatus = () => fetch(`${API}/api/status`);',
        'export const loadHealth = () => fetch(`${API}/api/health`);',
        '',
      ].join('\n'),
      'web/wrapped.js': [
        `const API = '/api';`,
        'function getJson(url) {',
        '  return fetch(url).then((res) => res.json());',
        '}',
        'export const loadStatusThroughWrapper = () => getJson(`${API}/api/status`);',
        '',
      ].join('\n'),
      // Only the path under the base reaches the route, the one of this repository.
      'web/under-base.js':
        "const V1 = '/api/v1';\nexport const loadV1Status = () => fetch(`${V1}/status`);\n",
    };
    writeFixtureRepo(repo, sources);
    result = await runPipelineFromRepo(repo, () => {}, {});
    result.graph.forEachRelationship((rel) => void relationships.push(rel));
  }, 120_000);

  afterAll(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it.each([
    { label: 'a direct request', file: 'web/direct.js' },
    { label: 'a wrapper call', file: 'web/wrapped.js' },
  ])('counts $label once', ({ file }) => {
    const edges = relationships.filter(
      (rel) =>
        rel.type === 'FETCHES' &&
        String(result.graph.getNode(rel.sourceId)?.properties.filePath) === file,
    );
    expect(edges.map((rel) => rel.targetId)).toHaveLength(1);
    // Two readings, one route: the file sent one request, so no `fetches:` field.
    expect(edges[0].reason).not.toContain('fetches:');
  });

  it('reads a base in a repository that has a single route', () => {
    const edges = relationships.filter(
      (rel) =>
        rel.type === 'FETCHES' &&
        String(result.graph.getNode(rel.sourceId)?.properties.filePath) === 'web/under-base.js',
    );
    expect(edges.map((rel) => rel.reason)).toEqual([
      expect.stringMatching(/^fetch-url-match\|.*base:V1=\/api\/v1$/),
    ]);
  });

  it('counts two requests of one file as two', () => {
    const [edge, ...others] = relationships.filter(
      (rel) =>
        rel.type === 'FETCHES' &&
        String(result.graph.getNode(rel.sourceId)?.properties.filePath) === 'web/twice.js',
    );
    expect(others).toEqual([]);
    expect(edge.reason.split('|')).toContain('fetches:2');
  });
});

describe('the group contracts of requests linked under a base', () => {
  let repo: string;
  let result: PipelineResult;

  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-fetch-url-base-group-'));
    const sources: Record<string, string> = {
      'server/index.js': [
        `const express = require('express');`,
        'const app = express();',
        `app.post('/api/orders', (req, res) => res.json({ ok: true }));`,
        `app.delete('/api/sessions', (req, res) => res.json({ ok: true }));`,
        'module.exports = app;',
        '',
      ].join('\n'),
      'web/constants.js': `export const API_BASE = '/api';\n`,
      'web/client.js': [
        `import { API_BASE } from './constants';`,
        'export async function createOrder(body) {',
        "  return fetch(`${API_BASE}/orders`, { method: 'POST', body });",
        '}',
        'export async function endSession() {',
        "  return fetch(`${API_BASE}/sessions`, { method: 'DELETE' });",
        '}',
        '',
      ].join('\n'),
    };
    writeFixtureRepo(repo, sources);
    result = await runPipelineFromRepo(repo, () => {}, {});
  }, 120_000);

  afterAll(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('gives each contract the method and the function of its request', async () => {
    // The rows the extractor asks the graph for, from the pipeline's own graph.
    const edges: Record<string, unknown>[] = [];
    result.graph.forEachRelationship((rel) => {
      if (rel.type !== 'FETCHES') return;
      edges.push({
        fileId: rel.sourceId,
        filePath: result.graph.getNode(rel.sourceId)?.properties.filePath,
        routePath: result.graph.getNode(rel.targetId)?.properties.name,
        routeId: rel.targetId,
        fetchReason: rel.reason,
      });
    });
    const symbols: Record<string, unknown>[] = [];
    for (const node of result.graph.iterNodes())
      if (node.label === 'Function')
        symbols.push({
          uid: node.id,
          name: node.properties.name,
          filePath: node.properties.filePath,
          startLine: node.properties.startLine,
          endLine: node.properties.endLine,
          labels: [node.label],
        });
    expect(edges.map((edge) => `${edge.routePath} ${edge.fetchReason}`).sort()).toEqual([
      expect.stringMatching(/^\/api\/orders fetch-url-match\|.*base:API_BASE=\/api$/),
      expect.stringMatching(/^\/api\/sessions fetch-url-match\|.*base:API_BASE=\/api$/),
    ]);

    const rows = async (query: string, params?: Record<string, unknown>) => {
      if (query.includes('HANDLES_ROUTE')) return [];
      if (query.includes("'FETCHES'")) return edges;
      if (!query.includes('UNION ALL')) return [];
      const asked = Array.isArray(params?.filePaths)
        ? params.filePaths.map(String)
        : [String(params?.filePath ?? '')];
      return symbols.filter((symbol) => asked.includes(String(symbol.filePath)));
    };
    const contracts = await new HttpRouteExtractor().extract(rows, repo, {
      id: 'web',
      path: 'web',
      repoPath: repo,
      storagePath: path.join(repo, '.gitnexus'),
    });
    expect(
      contracts
        .filter((c) => c.role === 'consumer' && c.meta.extractionStrategy === 'graph_assisted')
        .map((c) => [c.contractId, c.symbolName])
        .sort(),
    ).toEqual([
      ['http::DELETE::/api/sessions', 'endSession'],
      ['http::POST::/api/orders', 'createOrder'],
    ]);
  });
});

describe('settled exports and individual fetch sites', () => {
  const sources: Record<string, string> = {
    'real.js': `function request(url) { return fetch(url); } exports.request = request;`,
    'config.js': `exports.API = '/cfg';`,
    'barrel.js': `const { request } = require('./real'); exports.request = null; exports.request = request;`,
    'forward.js': `const { request } = require('./barrel'); exports.run = () => request('/wrapper-real');`,
    'config-barrel.js': `const { API } = require('./config'); exports.API = null; exports.API = API;`,
    'base-forward.js':
      "const { API } = require('./config-barrel'); exports.run = () => fetch(`${API}/forward`, {method: 'DELETE'});",
    'cycle-config.js': `exports.API = '/initial'; require('./cycle'); exports.API = '/final';`,
    'cycle.js':
      "const { API } = require('./cycle-config'); exports.run = () => fetch(`${API}/cycle`, {method: 'DELETE'});",
    'opaque-config.js':
      "exports.API='/first'; const name='./opaque'; require(name); exports.API='/final';",
    'opaque.js':
      "const {API}=require('./opaque-config'); exports.run=()=>fetch(`${API}/opaque`,{method:'DELETE'});",
    'loader-config.js':
      "exports.API='/first';const load=require;load('./loader');exports.API='/final';",
    'loader.js':
      "const {API}=require('./loader-config');exports.run=()=>fetch(`${API}/aliased-load`,{method:'DELETE'});",
    'write.js':
      "const cfg = require('./config'); const alias = cfg; alias.API = '/actual'; const { API } = require('./config'); exports.run = () => fetch(`${API}/mutable`, {method: 'PATCH'});",
    'shadow.js':
      "const API = '/api'; function fetch(key) { return key; } exports.run = () => fetch(`${API}/local`, {method: 'POST'});",
    'environment.js':
      "const { env } = require('node:process'); env.TEST_FETCH = '/actual'; const API = process.env.TEST_FETCH || '/false'; exports.run = () => fetch(`${API}/env`, {method: 'POST'});",
    'owner.js':
      "globalThis.cfg = { process: { env: { API: '/actual' } } }; const API = cfg.process.env.API || '/false'; exports.run = () => fetch(`${API}/owner`, {method: 'POST'});",
    'global.js':
      "globalThis.process = {env: {API: '/actual'}}; const API = process.env.API || '/false'; fetch(`${API}/global`, {method: 'POST'});",
    'alias.js':
      "var API = '/false'; const page = globalThis; page.API = '/actual'; fetch(`${API}/alias`, {method: 'POST'});",
    'double.js': "const API='/api'; exports.run = () => fetch(`${API}/a//b`, {method: 'POST'});",
    'blocks.js':
      "exports.run = () => { { const API='/one'; fetch(`${API}/items`, {method:'PUT'}); } { const API='/two'; fetch(`${API}/items`, {method:'PATCH'}); } };",
    'combined.js': [
      "const API='/plain';",
      "function makeOne() { return fetch('/plain/both', {method:'POST'}); }",
      "function makeTwo() { return fetch(`${API}/both`, {method:'POST'}); }",
      'module.exports = {makeOne, makeTwo};',
    ].join('\n'),
    'fragment.js':
      "const API='/api'; exports.run=()=>fetch(`${API}/fragment#header`, {method:'POST'});",
    'numeric.js': "const API='/v/'+2; exports.run=()=>fetch(`${API}/save`, {method:'POST'});",
    'comment.js':
      "const API='/api'; exports.run=()=>fetch(`${API /* | */}/comment`, {method:'POST'});",
  };
  const providers = [
    ['get', '/wrapper-real'],
    ['delete', '/cfg/forward'],
    ['delete', '/final/cycle'],
    ['delete', '/final/opaque'],
    ['delete', '/final/aliased-load'],
    ['patch', '/cfg/mutable'],
    ['post', '/api/local'],
    ['post', '/false/env'],
    ['post', '/false/owner'],
    ['post', '/false/global'],
    ['post', '/false/alias'],
    ['post', '/api/a/b'],
    ['put', '/one/items'],
    ['patch', '/two/items'],
    ['post', '/plain/both'],
    ['post', '/api/fragment'],
    ['post', '/v/2/save'],
    ['post', '/api/comment'],
  ];
  let repo: string;
  const edges: Record<string, unknown>[] = [];
  let contracts: string[][];
  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-fetch-sites-'));
    writeFixtureRepo(repo, {
      'server.js': [
        "const app = require('express')();",
        ...providers.map(([method, url]) => `app.${method}('${url}', (req,res) => res.end());`),
      ].join('\n'),
      ...sources,
    });
    const { graph } = await runPipelineFromRepo(repo, () => {}, {});
    for (const rel of graph.iterRelationshipsByType('FETCHES'))
      edges.push({
        fileId: rel.sourceId,
        filePath: graph.getNode(rel.sourceId)?.properties.filePath,
        routePath: graph.getNode(rel.targetId)?.properties.name,
        routeId: rel.targetId,
        fetchReason: rel.reason,
      });
    const symbols = [...graph.iterNodes()]
      .filter((n) => n.label === 'Function')
      .map((n) => ({ ...n.properties, uid: n.id, labels: [n.label] }));
    const query = async (q: string, p?: Record<string, unknown>) => {
      if (q.includes("'FETCHES'")) return edges;
      if (!q.includes('UNION ALL')) return [];
      const files = Array.isArray(p?.filePaths) ? p.filePaths : [p?.filePath];
      return symbols.filter((s) => files.includes(s.filePath));
    };
    const extracted = await new HttpRouteExtractor().extract(query, repo, {
      id: 'web',
      path: '.',
      repoPath: repo,
      storagePath: path.join(repo, '.gitnexus'),
    });
    contracts = extracted
      .filter((c) => c.role === 'consumer' && c.meta.extractionStrategy === 'graph_assisted')
      .map((c) => [c.symbolRef.filePath, c.contractId, c.symbolName]);
  }, 120_000);
  afterAll(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it.each([
    'cycle',
    'opaque',
    'loader',
    'write',
    'shadow',
    'environment',
    'owner',
    'global',
    'alias',
    'double',
  ])('keeps an unproved prefix out of %s', (file) => {
    expect(edges.filter((e) => e.filePath === `${file}.js`)).toEqual([]);
  });
  it.each([
    ['forward', 'GET /wrapper-real'],
    ['base-forward', 'DELETE /cfg/forward'],
  ])('follows the final export used by %s', (file, route) => {
    expect(edges.filter((e) => e.filePath === `${file}.js`).map((e) => e.routeId)).toEqual([
      `Route:${route}`,
    ]);
  });
  it.each([
    [
      'blocks',
      [
        ['http::PATCH::/two/items', 'run'],
        ['http::PUT::/one/items', 'run'],
      ],
    ],
    [
      'combined',
      [
        ['http::POST::/plain/both', 'makeOne'],
        ['http::POST::/plain/both', 'makeTwo'],
      ],
    ],
    ['fragment', [['http::POST::/api/fragment', 'run']]],
    ['numeric', [['http::POST::/v/2/save', 'run']]],
    ['comment', [['http::POST::/api/comment', 'run']]],
  ] as const)('uses the method and caller of each contributing request in %s', (file, expected) => {
    expect(
      contracts
        .filter(([name]) => name === `${file}.js`)
        .map(([, ...row]) => row)
        .sort(),
    ).toEqual(expected);
  });
});
