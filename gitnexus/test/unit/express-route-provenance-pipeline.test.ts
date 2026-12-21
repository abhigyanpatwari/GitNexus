import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getNodesByLabel,
  getRelationships,
  runPipelineFromRepo,
} from '../integration/resolvers/helpers.js';

describe('framework receiver provenance through ingestion', () => {
  it('keeps GET ordering for duplicate registrations on the same router and handler', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-duplicate-routes-'));
    try {
      fs.writeFileSync(
        path.join(root, 'server.ts'),
        `
        import express from 'express';
        const app = express();
        const other = express();
        const enabled = process.env.FEATURE;
        function handle() {}
        function different() {}
        if (enabled) app.get('/split', handle);
        app.get('/split', handle);
        app.head('/split', handle);
        if (enabled) { app.get('/nested', handle); }
        app.get('/nested', handle);
        app.head('/nested', handle);
        const saved = app.route('/saved');
        app.head('/saved', handle);
        if (enabled) app.get('/saved', handle);
        saved.get(handle);
        if (enabled) other.get('/router', handle);
        app.get('/router', handle);
        app.head('/router', handle);
        if (enabled) app.get('/handler', different);
        app.get('/handler', handle);
        app.head('/handler', handle);
        if (enabled) app.head('/explicit', handle); app.get('/explicit', handle); app.head('/explicit', handle);
      `,
      );
      fs.writeFileSync(
        path.join(root, 'client.ts'),
        ['split', 'nested', 'saved', 'router', 'handler', 'explicit']
          .map((name) => `fetch('/${name}', { method: 'HEAD' });`)
          .join('\n'),
      );
      const result = await runPipelineFromRepo(root, () => {});
      const targets = getRelationships(result, 'FETCHES').map((edge) => edge.rel.targetId);
      expect(targets.sort()).toEqual([
        'Route:GET /nested',
        'Route:GET /saved',
        'Route:GET /split',
        'Route:HEAD /explicit',
        'Route:HEAD /handler',
        'Route:HEAD /router',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it('distinguishes Vue registrations from same-line clients across reordered script blocks', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-vue-route-sites-'));
    try {
      fs.writeFileSync(
        path.join(root, 'server.ts'),
        `
        import express from 'express';
        export const app = express();
        function handle() {}
        app.head('/status', handle);
        app.options('/settings', handle);
        app.head('/ping', handle);
        app.options('/check', handle);
      `,
      );
      fs.writeFileSync(
        path.join(root, 'Mixed.vue'),
        `<script setup lang="ts">
        router.options('/settings', handle); axios.options('/check');
        app.head('/component', handle);
        </script>
        <template><main /></template>
        <script lang="ts">
        import express from 'express';
        import axios from 'axios';
        import { app } from './server';
        const router = express.Router();
        function handle() {}
        router.head('/status', handle); axios.head('/ping');
        app.use(process.env.MOUNT, router);
        </script>`,
      );
      fs.writeFileSync(
        path.join(root, 'Single.vue'),
        `<template><main /></template>
        <script lang="js">
        import express from 'express';
        const app = express();
        app.head('/status', () => {});
        </script>`,
      );
      // Both verbs appear at column four of their script row on source line two.
      fs.writeFileSync(
        path.join(root, 'Inline.vue'),
        `<script lang="ts">import { app } from './server'; import api from 'axios';
app.head('/inline', () => {});</script><script setup lang="ts">api.head('/ping');</script>`,
      );
      const result = await runPipelineFromRepo(root, () => {});
      const clients = getRelationships(result, 'FETCHES');
      expect(clients).toHaveLength(3);
      const inline = clients.find((edge) => edge.sourceFilePath === 'Inline.vue');
      expect(inline?.rel.targetId).toBe('Route:HEAD /ping');
      expect(inline?.rel.reason).toContain('|site:2:67:HEAD:');
      const request = (target: string) =>
        clients.find((edge) => edge.sourceFilePath === 'Mixed.vue' && edge.rel.targetId === target);
      expect(request('Route:HEAD /ping')?.rel.reason).toContain('|site:12:46:HEAD:');
      expect(request('Route:OPTIONS /check')?.rel.reason).toContain('|site:2:51:OPTIONS:');
      expect(getNodesByLabel(result, 'Route')).toContain('/component');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it('does not attribute a shadowing handler parameter to a global function', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-route-handler-shadow-'));
    try {
      fs.writeFileSync(
        path.join(root, 'server.ts'),
        `
        import express from 'express';
        function handler() {}
        function install(handler) { const app = express(); app.get('/shadow', handler); }
      `,
      );
      const result = await runPipelineFromRepo(root, () => {});
      expect(getNodesByLabel(result, 'Route')).toContain('/shadow');
      const edges = getRelationships(result, 'HANDLES_ROUTE').filter(
        (edge) => edge.target === '/shadow',
      );
      expect(edges).toHaveLength(1);
      expect(result.graph.getNode(edges[0].rel.sourceId)?.label).toBe('File');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it('preserves framework registration priority over a same-file data route table', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-route-source-priority-'));
    try {
      fs.writeFileSync(
        path.join(root, 'server.ts'),
        `
        import express from 'express';
        const app = express();
        function frameworkHandler() {} function tableHandler() {}
        const routes = [{ path: '/same', method: 'GET', handler: tableHandler }];
        app.get('/same', frameworkHandler);
      `,
      );
      const result = await runPipelineFromRepo(root, () => {});
      const handlers = getRelationships(result, 'HANDLES_ROUTE').filter(
        (edge) => edge.target === '/same' && edge.sourceLabel === 'Function',
      );
      expect(handlers.map((edge) => edge.source)).toEqual(['frameworkHandler']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it('preserves cross-file declaration priority when a later registration is a data table', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-route-file-priority-'));
    try {
      for (const file of ['a.ts', 'b.ts'])
        fs.writeFileSync(
          path.join(root, file),
          `
        import express from 'express'; const app = express();
        function handler() {} app.get('/same', handler);
      `,
        );
      const first = await runPipelineFromRepo(root, () => {});
      const winner = getRelationships(first, 'HANDLES_ROUTE').find(
        (edge) => edge.target === '/same' && edge.sourceLabel === 'File',
      )!.sourceFilePath;
      const loser = winner === 'a.ts' ? 'b.ts' : 'a.ts';
      fs.writeFileSync(
        path.join(root, loser),
        `
        function handler() {}
        const routes = [{ path: '/same', method: 'GET', handler }];
      `,
      );
      const changed = await runPipelineFromRepo(root, () => {});
      expect(
        getRelationships(changed, 'HANDLES_ROUTE')
          .filter((edge) => edge.target === '/same' && edge.sourceLabel === 'File')
          .map((edge) => edge.sourceFilePath),
      ).toEqual([winner]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it('keeps proven Hono routes and static mounts alongside unresolved Express mounts', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-route-dynamic-mount-'));
    try {
      fs.writeFileSync(
        path.join(root, 'server.ts'),
        `
        import express from 'express'; import { Hono } from 'hono';
        const app = express(); const hidden = express.Router(); const mixed = express.Router();
        function handler() {}
        hidden.get('/hidden', handler); mixed.get('/visible', handler);
        app.use(runtimePrefix, hidden); app.use(runtimePrefix, mixed); app.use('/static', mixed);
        const edge = new Hono(); edge.get('/hono', handler);
      `,
      );
      const result = await runPipelineFromRepo(root, () => {});
      expect(getNodesByLabel(result, 'Route').sort()).toEqual(['/hono', '/static/visible']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it('honors configured local modules that shadow a framework package specifier', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-route-package-shadow-'));
    try {
      fs.writeFileSync(
        path.join(root, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { express: ['./local.ts'] } },
        }),
      );
      fs.writeFileSync(
        path.join(root, 'local.ts'),
        `export default function storage() { return new Map(); }`,
      );
      fs.writeFileSync(
        path.join(root, 'server.ts'),
        `
        import express from 'express'; import { Hono } from 'hono';
        const storage = express(); storage.get('/not-http', 'fallback');
        const edge = new Hono(); edge.get('/hono', () => {});
      `,
      );
      const result = await runPipelineFromRepo(root, () => {});
      expect(getNodesByLabel(result, 'Route')).toEqual(['/hono']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it('uses the mount prefix for an Express Router endpoint', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-route-mount-'));
    try {
      fs.writeFileSync(
        path.join(root, 'server.ts'),
        `
        import express from 'express';
        const app = express();
        const router = express.Router();
        router.get('/users', handler);
        app.use('/api', router);
        function handler() {}
      `,
      );
      const result = await runPipelineFromRepo(root, () => {});
      expect(getNodesByLabel(result, 'Route').sort()).toEqual(['/api/users']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it('reads route paths from constants another file declares, and not behind an import cycle', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-route-imported-constant-'));
    try {
      fs.writeFileSync(
        path.join(root, 'paths.ts'),
        `export const API = '/api'; export const USERS = '/users';`,
      );
      fs.writeFileSync(
        path.join(root, 'cyclic.ts'),
        `import './server'; export const ORDERS = '/orders';`,
      );
      fs.writeFileSync(
        path.join(root, 'server.ts'),
        `
        import express from 'express';
        import { API, USERS } from './paths';
        import { ORDERS } from './cyclic';
        const app = express();
        const router = express.Router();
        router.get(USERS, handler);
        router.get(ORDERS, handler);
        app.use(API, router);
        function handler() {}
      `,
      );
      const result = await runPipelineFromRepo(root, () => {});
      expect(getNodesByLabel(result, 'Route').sort()).toEqual(['/api/users']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it('keeps the proven Express endpoint and rejects an unrelated storage method', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-route-provenance-'));
    try {
      fs.writeFileSync(
        path.join(root, 'server.ts'),
        `
        import express from 'express';
        const app = express();
        app.get('/real', handler);
        const storage = new Map();
        storage.get('/not-http', 'fallback');
        function handler() {}
      `,
      );
      const result = await runPipelineFromRepo(root, () => {});
      expect(getNodesByLabel(result, 'Route').sort()).toEqual(['/real']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60000);
});
