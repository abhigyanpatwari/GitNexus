import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../src/types/pipeline.js';
import { parseFilesWithWorkers } from '../helpers/worker-parse.js';

const FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'flask-route-methods-app');

// Nested function IDs include the enclosing scope and zero-based source position.
const factoryLine = readFileSync(path.join(FIXTURE, 'app.py'), 'utf8')
  .split('\n')
  .findIndex((line) => line.includes('def factory_view('));
const factoryView = `register_views.factory_view@${factoryLine}:4`;

// Expected method, URL and handler. A wildcard keeps its URL-only identity
// even when specific methods are declared on the same path.
const endpoints = (
  [
    ['POST', '/pay', 'pay'],
    ['PUT', '/pay', 'pay'],
    ['POST', '/bulk', 'bulk'],
    ['PUT', '/bulk', 'bulk'],
    ['POST', '/nested', 'bulk'],
    ['PATCH', '/nested', 'bulk'],
    ['GET', '/form', 'form'],
    ['POST', '/form', 'form'],
    ['POST', '/api/pay', 'attached_pay'],
    ['PUT', '/api/pay', 'attached_pay'],
    ['POST', '/live', 'live'],
    ['GET', '/factory', factoryView],
    ['POST', '/factory', factoryView],
    ['POST', '/public', factoryView],
    ['PUT', '/public', factoryView],
    ['PUT', '/first', 'save'],
    ['GET', '/save', 'save'],
    ['POST', '/save', 'save'],
    ['GET', '/queued', 'save'],
    ['POST', '/queued', 'save'],
    ['GET', '/bound', 'save'],
    ['POST', '/bound', 'save'],
    ['POST', '/submit', 'submit'],
    ['PUT', '/submit', 'submit'],
    ['GET', '/wired', 'wired_form'],
    ['POST', '/wired', 'wired_form'],
    ['GET', '/selected', 'binding_cases'],
    ['POST', '/selected', 'binding_cases'],
    ['POST', '/returned', 'binding_cases'],
    ['PATCH', '/returned', 'binding_cases'],
    ['POST', '/search/submit', 'binding_cases'],
    ['PUT', '/search/submit', 'binding_cases'],
    ['GET', '/plain', 'plain'],
    ['*', '/dynamic', 'dynamic'],
    ['GET', '/search', 'search'],
    ['POST', '/search', 'search'],
    ['PATCH', '/search', 'update_search'],
    ['POST', '/short', 'short'],
    ['PUT', '/search/details', 'details'],
    ['DELETE', '/search/details', 'details'],
    ['HEAD', '/status', 'status'],
    ['OPTIONS', '/status', 'status'],
    ['TRACE', '/status', 'status'],
    ['CONNECT', '/status', 'status'],
    ['POST', '/mixed', 'mixed'],
    ['PATCH', '/mixed', 'mixed'],
    ['*', '/mixed', 'mixed'],
    ['GET', '/default', 'default_view'],
    ['GET', '/options', 'options_view'],
    ['POST', '/options', 'options_view'],
    ['GET', '/search/empty', 'empty_options'],
    ['*', '/opaque', 'opaque'],
    ['GET', '/keys', 'by_key'],
    ['POST', '/keys', 'by_key'],
    ['PUT', '/expanded', 'by_key'],
    ['DELETE', '/expanded', 'by_key'],
    ['POST', '/replaced', 'replaced'],
    ['PATCH', '/replaced', 'replaced'],
    ['GET', '/forward', 'forwarded'],
    ['POST', '/search/forward', 'forwarded_writes'],
    ['PUT', '/search/forward', 'forwarded_writes'],
    ['POST', '/joined', 'joined'],
    ['PATCH', '/joined', 'joined'],
    ['PATCH', '/override', 'joined'],
  ] as const
).map(([method, name, handler]) => ({
  method,
  name,
  id: method === '*' ? `Route:${name}` : `Route:${method} ${name}`,
  handlerSymbolId: `Function:app.py:${handler}`,
}));

describe('Flask route methods (#4873)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(FIXTURE, () => {}, {});
  }, 60_000);

  it('stores exactly one Route per method and path with its handler identity', () => {
    const routes = [...result.graph.iterNodes()].filter((node) => node.label === 'Route');
    expect(routes).toHaveLength(endpoints.length);
    for (const { id, method, name, handlerSymbolId } of endpoints) {
      expect(result.graph.getNode(id), id).toMatchObject({
        label: 'Route',
        properties: { method, name, handlerSymbolId },
      });
    }
  });

  it('links each route once to both its file and its function', () => {
    const links = [...result.graph.iterRelationshipsByType('HANDLES_ROUTE')].map(
      (rel) => `${rel.sourceId} -> ${rel.targetId}`,
    );
    const expected = endpoints.flatMap(({ id, handlerSymbolId }) => [
      `File:app.py -> ${id}`,
      `${handlerSymbolId} -> ${id}`,
    ]);
    expect(links.sort()).toEqual(expected.sort());
  });
});

it('maps both normalized and ASCII decorators back to notebook source rows', async () => {
  const cells = [
    { cell_type: 'code', source: ['from flask import Flask\n', 'app = Flask(__name__)\n'] },
    { cell_type: 'markdown', source: ['Example routes\n'] },
    {
      cell_type: 'code',
      source: [
        '@app.route("/plain")\n',
        'def plain(): pass\n',
        '@app.ｒoute("/mapped", methods=["GET", "POST"])\n',
        'def mapped(): pass\n',
      ],
    },
  ];
  const metadata = { kernelspec: { language: 'python', name: 'python3' } };
  const content = JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata, cells }, null, 2);
  const row = (text: string) => content.split('\n').findIndex((line) => line.includes(text));
  const { data } = await parseFilesWithWorkers([{ path: 'views.ipynb', content }]);
  const routes = data.decoratorRoutes.map(({ routePath, httpMethod, lineNumber }) => [
    routePath,
    httpMethod,
    lineNumber,
  ]);
  expect(routes).toHaveLength(3);
  expect(routes).toContainEqual(['/plain', 'GET', row('@app.route')]);
  expect(routes).toContainEqual(['/mapped', 'GET', row('@app.ｒoute')]);
  expect(routes).toContainEqual(['/mapped', 'POST', row('@app.ｒoute')]);
}, 60_000);
