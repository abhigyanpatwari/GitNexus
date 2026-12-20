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
      const enabled = process.env.FEATURE === 'on';
      if (enabled) app.get('/conditional', handle);
      if (!enabled) app.head('/conditional', handle);
      enabled && app.get('/guarded', handle);
      app.head('/guarded', handle);
      let slot = enabled;
      slot &&= app.get('/lazy', handle);
      app.head('/lazy', handle);
      slot = app.get('/assigned', handle);
      app.head('/assigned', handle);
      const guardedBuilder = app.route('/conditional-builder');
      if (enabled) guardedBuilder.get(handle);
      app.head('/conditional-builder', handle);
      if (enabled) { app.get('/together', handle); app.head('/together', handle); }
      app.get('/fluent', handle).head('/fluent', handle);
      app.get('/duplicate', handle); if (enabled) app.get('/duplicate', handle);
      app.head('/duplicate', handle);
      if (enabled) app.get('/reverse', handle); app.get('/reverse', handle);
      app.head('/reverse', handle);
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
      app.head('/special/:id', handle);
      app.options('/special/:id', handle);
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
      'conditional.js': "fetch('/conditional', { method: 'HEAD' });",
      'guarded.js': "fetch('/guarded', { method: 'HEAD' });",
      'lazy.js': "fetch('/lazy', { method: 'HEAD' });",
      'assigned.js': "fetch('/assigned', { method: 'HEAD' });",
      'conditional-builder.js': "fetch('/conditional-builder', { method: 'HEAD' });",
      'together.js': "fetch('/together', { method: 'HEAD' });",
      'fluent.js': "fetch('/fluent', { method: 'HEAD' });",
      'duplicate.js': "fetch('/duplicate', { method: 'HEAD' });",
      'reverse.js': "fetch('/reverse', { method: 'HEAD' });",
      'earlier.js': "fetch('/earlier/42', { method: 'HEAD' });",
      'shared.js': "fetch('/shared', { method: 'HEAD' });",
      'saved.js': "fetch('/saved', { method: 'HEAD' });",
      'both.js': "fetch('/both', { method: 'HEAD' });",
      'same-line.js': "fetch('/same-line', { method: 'HEAD' });",
      'check.js':
        "const axios = require('axios'); axios.head('/status'); axios.options('/config');",
      'withheld.js': `import express from 'express';
        const app = express();
        function handle() {}
        app.head('/special/status!', handle);
        app.options('/special/config!', handle);`,
      'special.js': `import axios from 'axios';
        axios.head('/special/status!'); axios.options('/special/config!');`,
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

  it('only orders a GET ahead of HEAD in a shared sequence of statements', () => {
    expect(targets('conditional.js')).toEqual(['Route:HEAD /conditional']);
    expect(targets('guarded.js')).toEqual(['Route:HEAD /guarded']);
    expect(targets('lazy.js')).toEqual(['Route:HEAD /lazy']);
    expect(targets('assigned.js')).toEqual(['Route:GET /assigned']);
    expect(targets('conditional-builder.js')).toEqual(['Route:HEAD /conditional-builder']);
    expect(targets('together.js')).toEqual(['Route:GET /together']);
    expect(targets('fluent.js')).toEqual(['Route:GET /fluent']);
  });

  it('retains the ordered GET when a conditional duplicate shares its source line', () => {
    expect(targets('duplicate.js')).toEqual(['Route:GET /duplicate']);
    expect(targets('reverse.js')).toEqual(['Route:GET /reverse']);
  });

  it('excludes registrations on dynamically mounted routers while retaining Axios calls', () => {
    // Keep the client on the same line as the HEAD registration.
    expect(targets('server.js')).toEqual(['Route:GET /api/cats']);
    expect(targets('check.js')).toEqual(['Route:HEAD /status', 'Route:OPTIONS /config']);
  });

  it('excludes registrations even when their paths are withheld for Express 5', () => {
    expect(targets('withheld.js')).toEqual([]);
    expect(targets('special.js')).toEqual([
      'Route:HEAD /special/:id',
      'Route:OPTIONS /special/:id',
    ]);
  });

  it('resolves a namespace helper even when its export is named like a verb', () => {
    expect(targets('health.js')).toEqual(['Route:GET /health']);
  });

  it('filters by method before resolving a tie between template paths', () => {
    expect(targets('template.js')).toEqual(['Route:GET /items/old']);
    expect(targets('unknown.js')).toEqual([]);
  });
});
