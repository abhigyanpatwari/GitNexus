import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { createTempDir } from '../helpers/test-db.js';

it('joins a typed Kratos registration to an imported request wrapper and its app caller', async () => {
  const tmp = await createTempDir('mini-program-routes-');
  try {
    const files: Record<string, string> = {
      'go.mod': 'module example.org/catalog\n\ngo 1.22\n',
      'routes.go': `package catalog
import transport "github.com/go-kratos/kratos/v2/transport/http"
type Catalog interface { List() }
func register(s *transport.Server, service Catalog) {
  r := s.Route("/v1")
  r.POST("/items", makeList(service))
  r.GET("/items", makeList(service))
}
func makeList(service Catalog) func() {
  return func() { service.List() }
}`,
      'client/send.js': `export function send(options) {
  return new Promise(resolve => wx.request({ ...options, url: options.url, success: resolve }))
}`,
      'client/app.js': `import {send as issue} from './send'
App({
  refresh() {
    wx.login({ success() { issue({ method: 'POST', url: '/v1/items' }) } })
  }
})`,
      'client/pages/list.js': `const app = getApp()
Page({
  onLoad() { app.refresh() }
})`,
      'client/direct.js': `wx.request({url: '/v1/items', method: 'GET'})`,
      'client/local.js': `function request(options) { return options.url }
request({url: '/v1/items', method: 'GET'})
function fake(wx) { wx.request({url: '/v1/items'}) }`,
    };
    for (const [name, content] of Object.entries(files)) {
      const dest = path.join(tmp.dbPath, name);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, content);
    }
    const { graph } = await runPipelineFromRepo(tmp.dbPath, () => {}, {});
    const post = 'Route:POST /v1/items';
    const get = 'Route:GET /v1/items';
    expect(graph.getNode(post)?.properties.handlerSymbolId).toBe('Function:routes.go:makeList');
    const fetches = [...graph.iterRelationshipsByType('FETCHES')];
    expect(fetches.map((e) => [e.sourceId, e.targetId]).sort()).toEqual([
      ['File:client/app.js', post],
      ['File:client/direct.js', get],
    ]);
    const via = fetches.find((e) => e.targetId === post)?.reason;
    const caller = [...graph.iterRelationshipsByType('CALLS')].find(
      (e) =>
        e.reason === 'mini-program-app' && graph.getNode(e.sourceId)?.properties.name === 'onLoad',
    );
    expect(caller).toBeDefined();
    expect(via).toContain('|via:' + caller!.targetId);
  } finally {
    await tmp.cleanup();
  }
}, 60_000);
