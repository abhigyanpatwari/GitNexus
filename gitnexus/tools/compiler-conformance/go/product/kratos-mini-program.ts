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
  await cp(path.resolve(import.meta.dirname, backend), project, { recursive: true });
  await cp(path.resolve(import.meta.dirname, '../testdata/mini-program'), project, {
    recursive: true,
  });
  const { graph } = await runPipelineFromRepo(project, () => {});
  const post = 'Route:POST /v1/items';
  assert.equal(
    graph.getNode('Route:POST /v1/qualified')?.properties.handlerSymbolId,
    'Function:handlers/list.go:NewItems',
  );
  const get = 'Route:GET /v1/items';
  for (const route of [get, post]) {
    assert.equal(graph.getNode(route)?.properties.handlerSymbolId, 'Function:routes.go:makeList');
  }
  const fetches = [...graph.iterRelationshipsByType('FETCHES')];
  assert.equal(fetches.length, 3);
  assert.deepEqual(
    new Set(fetches.map((e) => [e.sourceId, e.targetId])),
    new Set([
      ['File:client/app.js', post],
      ['File:client/direct.js', get],
      ['File:client/local.js', post],
    ]),
  );
  const via = fetches.find((e) => e.sourceId === 'File:client/app.js')?.reason;
  const calls = [...graph.iterRelationshipsByType('CALLS')].filter(
    (e) => e.reason === 'mini-program-app',
  );
  const repeated = calls.filter(
    (edge) => graph.getNode(edge.sourceId)?.properties.name === 'onRepeat',
  );
  assert.equal(repeated.length, 2);
  assert.equal(repeated[0].targetId, repeated[1].targetId);
  assert.notEqual(repeated[0].id, repeated[1].id);
  for (const [page, method] of [
    ['onLoad', 'refresh'],
    ['onRetry', 'retry'],
  ]) {
    const caller = calls.find((e) => graph.getNode(e.sourceId)?.properties.name === page);
    assert.ok(caller, page);
    assert.equal(graph.getNode(caller.targetId)?.properties.name, method);
    assert.ok(via?.split('|').includes('via:' + caller.targetId), method);
  }
  const configured = await runPipelineFromRepo(project, () => {}, { fetchWrappers: ['request'] });
  const local = [...configured.graph.iterRelationshipsByType('FETCHES')].filter(
    (edge) => edge.sourceId === 'File:client/local.js',
  );
  assert.equal(local.length, 2);
  assert.deepEqual(new Set(local.map((edge) => edge.targetId)), new Set([get, post]));
});
