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
      app.get('/first', handle); app.head('/first', handle);
      app.get('/earlier/:id', handle);
      app.head('/earlier/:userId', handle);
      app.route('/shared').get(handle).head(handle);
      const saved = app.route('/saved');
      app.head('/saved', handle);
      saved.get(handle);
      const both = app.route('/both');
      app.head('/both', handle);
      function fromBuilder(req, res) { res.end(); }
      both.get(handle).head(fromBuilder);
      app.route('/same-line').get(handle).head(handle); app.head('/same-line', handle);
      const hidden = express.Router();
      hidden.head('/status', handle);
      hidden.options('/config', handle);
      app.use(process.env.MOUNT, hidden);
      app.head('/status', handle);
      app.options('/config', handle);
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
      'first.js': "fetch('/first', { method: 'HEAD' });",
      'earlier.js': "fetch('/earlier/42', { method: 'HEAD' });",
      'shared.js': "fetch('/shared', { method: 'HEAD' });",
      'saved.js': "fetch('/saved', { method: 'HEAD' });",
      'both.js': "fetch('/both', { method: 'HEAD' });",
      'same-line.js': "fetch('/same-line', { method: 'HEAD' });",
      'check.js':
        "const axios = require('axios'); axios.head('/status'); axios.options('/config');",
      'install.js': `import express from 'express';
        import * as registrations from './registrations.js';
        const app = express();
        registrations.head(app);`,
      'registrations.js': "export function head(app) { app.get('/health', () => {}); }",
      'health.js': "fetch('/health');",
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

  it('uses a GET for HEAD when the application or router has no earlier HEAD handler', () => {
    expect(targets('head.js')).toEqual(['Route:GET /api/cats']);
    expect(targets('explicit.js')).toEqual(['Route:HEAD /explicit']);
    expect(targets('person.js')).toEqual(['Route:HEAD /people/:personId']);
    expect(targets('mounted.js')).toEqual(['Route:GET /service/status']);
  });

  it('follows separate registrations in order but prefers HEAD on the same route builder', () => {
    expect(targets('first.js')).toEqual(['Route:GET /first']);
    expect(targets('earlier.js')).toEqual(['Route:GET /earlier/:id']);
    expect(targets('shared.js')).toEqual(['Route:HEAD /shared']);
    expect(targets('saved.js')).toEqual(['Route:GET /saved']);
    expect(targets('both.js')).toEqual(['Route:HEAD /both']);
    expect(result().graph.getNode('Route:HEAD /both')?.properties.handlerSymbolId).toBe(
      'Function:server.js:fromBuilder',
    );
    expect(targets('same-line.js')).toEqual(['Route:HEAD /same-line']);
  });

  it('excludes registrations on dynamically mounted routers while retaining Axios calls', () => {
    // Keep the client on the same line as the HEAD registration.
    expect(targets('server.js')).toEqual(['Route:GET /api/cats']);
    expect(targets('check.js')).toEqual(['Route:HEAD /status', 'Route:OPTIONS /config']);
  });

  it('resolves a namespace helper even when its export is named like a verb', () => {
    expect(targets('health.js')).toEqual(['Route:GET /health']);
  });

  it('filters by method before resolving a tie between template paths', () => {
    expect(targets('template.js')).toEqual(['Route:GET /items/old']);
    expect(targets('unknown.js')).toEqual([]);
  });
});
