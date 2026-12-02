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
    const linked = relationships
      .filter((rel) => rel.type === 'FETCHES')
      .map((rel) => String(result.graph.getNode(rel.sourceId)?.properties.filePath));
    expect(linked).not.toContain('web/src/shadowed.js');
    // `api-config` is not a file of the repository: its `API_BASE` is unknown.
    expect(linked).not.toContain('web/src/package.js');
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
