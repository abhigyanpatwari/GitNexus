import assert from 'node:assert/strict';
import { it } from 'node:test';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';

it('joins a typed Kratos registration to an imported request wrapper and its app caller', async (t) => {
  const project = await mkdtemp(path.join(tmpdir(), 'mini-program-routes-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  const backend = '../../../../test/fixtures/compiler-conformance/go-kratos-mini-program';
  for (const dir of [backend, '../testdata/mini-program']) {
    await cp(path.resolve(import.meta.dirname, dir), project, { recursive: true });
  }
  const { graph } = await runPipelineFromRepo(project, () => {});
  const post = 'Route:POST /v1/items';
  const get = 'Route:GET /v1/items';
  for (const route of [get, post]) {
    assert.equal(graph.getNode(route)?.properties.handlerSymbolId, 'Function:routes.go:makeList');
  }
  const fetches = [...graph.iterRelationshipsByType('FETCHES')];
  assert.deepEqual(fetches.map((e) => [e.sourceId, e.targetId]).sort(), [
    ['File:client/app.js', post],
    ['File:client/direct.js', get],
  ]);
  const via = fetches.find((e) => e.targetId === post)?.reason;
  const caller = [...graph.iterRelationshipsByType('CALLS')].find(
    (e) =>
      e.reason === 'mini-program-app' && graph.getNode(e.sourceId)?.properties.name === 'onLoad',
  );
  assert.ok(caller);
  assert.equal(graph.getNode(caller.targetId)?.properties.name, 'refresh');
  assert.ok(via?.includes('|via:' + caller.targetId));
  const configured = await runPipelineFromRepo(project, () => {}, { fetchWrappers: ['request'] });
  const local = [...configured.graph.iterRelationshipsByType('FETCHES')].filter(
    (edge) => edge.sourceId === 'File:client/local.js',
  );
  assert.deepEqual(
    local.map((edge) => edge.targetId),
    [get],
  );
});
