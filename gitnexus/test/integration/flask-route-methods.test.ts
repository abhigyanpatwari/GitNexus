import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../src/types/pipeline.js';

const FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'flask-route-methods-app');

describe('Flask route methods (#4873)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(FIXTURE, () => {}, {});
  }, 60_000);

  it('stores one route per declared method', () => {
    const routes: string[] = [];
    result.graph.forEachNode((node) => {
      if (node.label === 'Route')
        routes.push(`${String(node.properties.method)} ${String(node.properties.name)}`);
    });

    expect(routes.sort()).toEqual([
      '* /dynamic',
      'GET /form',
      'GET /plain',
      'GET /search',
      'POST /form',
      'POST /pay',
      'POST /search',
      'POST /short',
    ]);
  });

  it('links every method of a route to its handler', () => {
    const handlers: string[] = [];
    result.graph.forEachRelationship((rel) => {
      if (rel.type !== 'HANDLES_ROUTE') return;
      const source = result.graph.getNode(rel.sourceId);
      if (source?.label === 'Function')
        handlers.push(`${String(source.properties.name)} -> ${rel.targetId}`);
    });

    expect(handlers.sort()).toEqual([
      'dynamic -> Route:/dynamic',
      'form -> Route:GET /form',
      'form -> Route:POST /form',
      'pay -> Route:POST /pay',
      'plain -> Route:GET /plain',
      'search -> Route:GET /search',
      'search -> Route:POST /search',
      'short -> Route:POST /short',
    ]);
  });
});
