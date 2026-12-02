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
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../src/types/pipeline.js';

const SERVER = `const express = require('express');
const app = express();

app.get('/api/users', (req, res) => res.json({ users: [] }));
app.get('/api/orders', (req, res) => res.json({ orders: [] }));
app.get('/api/items', (req, res) => res.json({ items: [] }));
app.get('/api/tags', (req, res) => res.json({ tags: [] }));
app.get('/api/teams', (req, res) => res.json({ teams: [] }));
app.get('/api/reports/:id', (req, res) => res.json({ report: null }));
app.get('/api/v1/users', (req, res) => res.json({ users: [] }));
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
    for (const [file, source] of Object.entries(SOURCES)) {
      await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await fs.writeFile(path.join(repo, file), source);
    }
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
  });

  it('does not read a parameter that shadows the import, nor guess a package module', () => {
    expect(linkedFiles()).not.toContain('web/src/shadowed.js');
    // `api-config` is not a file of the repository: its `API_BASE` is unknown.
    expect(linkedFiles()).not.toContain('web/src/package.js');
  });

  it('reads no base from a name two star exports give two constants', () => {
    expect(consumersOf('GET /api/conflict')).toEqual([]);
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
    };
    for (const [file, source] of Object.entries(sources)) {
      await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await fs.writeFile(path.join(repo, file), source);
    }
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
