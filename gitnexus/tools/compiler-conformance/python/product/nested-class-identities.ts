import assert from 'node:assert/strict';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import {
  findDanglingEdges,
  getNodesByLabelFull,
  getRelationships,
} from '../../../../test/helpers/resolution-graph.js';
import { compareCodeUnits } from '../../compare.mjs';
import { FIXTURES, runPipelineFromRepo, type PipelineResult } from '../support/fixtures.js';

describe('Python nested classes with the same simple name', () => {
  let result: PipelineResult;
  before(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'python-nested-tail-collision'),
      () => {},
    );
  });

  it('keeps the qualified identities of both Meta classes', () => {
    const classes = getNodesByLabelFull(result, 'Class').map(
      (node) => node.properties.qualifiedName,
    );
    assert.deepEqual(
      classes
        .filter((name) => name === 'UserForm.Meta' || name === 'PostForm.Meta')
        .sort(compareCodeUnits),
      ['PostForm.Meta', 'UserForm.Meta'],
    );
  });

  it('assigns the validators to their enclosing forms', () => {
    assert.deepEqual(findDanglingEdges(result, ['HAS_METHOD']), []);
    const methods = getRelationships(result, 'HAS_METHOD');
    for (const [member, owner] of [
      ['clean_username', 'UserForm'],
      ['clean_title', 'PostForm'],
    ]) {
      const edge = methods.find((entry) => entry.target === member);
      assert.ok(edge, member);
      assert.equal(result.graph.getNode(edge.rel.sourceId)?.properties.qualifiedName, owner);
    }
  });
});
