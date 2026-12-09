import assert from 'node:assert/strict';
import type { PipelineResult } from '../../../../dist/types/pipeline.js';
import { getNodesByLabel, getRelationships } from '../../../../test/helpers/resolution-graph.js';

export function assertUserAndRepoDefinitions(result: PipelineResult): void {
  const classes = new Set(getNodesByLabel(result, 'Class'));
  assert.ok(classes.has('User'));
  assert.ok(classes.has('Repo'));
  assert.equal(getNodesByLabel(result, 'Method').filter((name) => name === 'save').length, 2);
}

export function assertUserExtendsBaseModel(result: PipelineResult): void {
  const edges = getRelationships(result, 'EXTENDS');
  assert.equal(edges.length, 1);
  assert.equal(edges[0].source, 'User');
  assert.equal(edges[0].target, 'BaseModel');
}
