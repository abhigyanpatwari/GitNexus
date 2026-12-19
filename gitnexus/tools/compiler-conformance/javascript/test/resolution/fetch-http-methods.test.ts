import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

describe('HTTP methods on FETCHES edges (#4569)', () => {
  const result = useFixture(
    'fetch-methods',
    {
      'server.js': `const express = require('express');
      const axios = require('axios');
      const app = express();
      const router = express.Router();
      function handle(req, res) { res.end(); }
      app.get('/api/cats', handle);
      app.post('/api/cats', handle);
      app.head('/explicit', handle); axios.head('/api/cats');
      app.get('/explicit', handle);
      app.head('/people/:personId', handle);
      app.get('/people/:id', handle);
      app.get('/items/old', handle);
      app.post('/items/new', handle);
      router.get('/status', handle);
      app.use('/service', router);
      module.exports = app;`,
      'plain.js': "fetch('/api/cats');",
      'post.js': "fetch('/api/cats', { method: 'POST' });",
      'dynamic.js': "export const load = method => fetch('/api/cats', { method });",
      'spread.js': "export const load = opts => fetch('/api/cats', { ...opts });",
      'head.js': "fetch('/api/cats', { method: 'HEAD' });",
      'explicit.js': "fetch('/explicit', { method: 'HEAD' });",
      'person.js': "fetch('/people/42', { method: 'HEAD' });",
      'mounted.js': "fetch('/service/status', { method: 'HEAD' });",
      'template.js': 'export const get = id => fetch(`/items/${id}`);',
      'unknown.js': 'export const get = (id, opts) => fetch(`/items/${id}`, opts);',
    },
    { skipGraphPhases: true },
  );

  const targets = (file: string) =>
    getRelationships(result(), 'FETCHES')
      .filter((edge) => edge.sourceFilePath === file)
      .map((edge) => edge.rel.targetId)
      .sort();

  it('uses the GET default and explicit methods, preserving all candidates for unknown options', () => {
    expect(targets('plain.js')).toEqual(['Route:GET /api/cats']);
    expect(targets('post.js')).toEqual(['Route:POST /api/cats']);
    expect(targets('dynamic.js')).toEqual(['Route:GET /api/cats', 'Route:POST /api/cats']);
    expect(targets('spread.js')).toEqual(['Route:GET /api/cats', 'Route:POST /api/cats']);
  });

  it('uses Express GET for HEAD only when the application or router has no HEAD handler', () => {
    expect(targets('head.js')).toEqual(['Route:GET /api/cats']);
    expect(targets('explicit.js')).toEqual(['Route:HEAD /explicit']);
    expect(targets('person.js')).toEqual(['Route:HEAD /people/:personId']);
    expect(targets('mounted.js')).toEqual(['Route:GET /service/status']);
    // Keep the client on the same line as the HEAD registration.
    expect(targets('server.js')).toEqual(['Route:GET /api/cats']);
  });

  it('filters by method before resolving a tie between template paths', () => {
    expect(targets('template.js')).toEqual(['Route:GET /items/old']);
    expect(targets('unknown.js')).toEqual([]);
  });
});
