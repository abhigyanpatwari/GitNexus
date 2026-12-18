import assert from 'node:assert/strict';
import type { PipelineResult } from '../../../../dist/types/pipeline.js';
import { describe, it } from 'node:test';
import { ordered } from './ordered.mjs';
import {
  assertIncludes,
  edgeSet,
  getNodesByLabel,
  getRelationships,
  useDirectoryFixture,
} from './fixtures.js';

export function assertUserAndRepoDefinitions(result: PipelineResult): void {
  const classes = new Set(getNodesByLabel(result, 'Class'));
  assert.ok(classes.has('User'));
  assert.ok(classes.has('Repo'));
  assert.equal(getNodesByLabel(result, 'Method').filter((name) => name === 'save').length, 2);
  // Each class owns exactly one of them: two methods on one class would leave the other without one.
  const owners = getRelationships(result, 'HAS_METHOD')
    .filter((edge) => edge.sourceLabel === 'Class' && edge.target === 'save')
    .map((edge) => edge.source);
  assert.deepEqual(ordered(owners), ['Repo', 'User']);
}

export function assertUserExtendsBaseModel(result: PipelineResult): void {
  const edges = getRelationships(result, 'EXTENDS');
  assert.equal(edges.length, 1);
  assert.equal(edges[0].source, 'User');
  assert.equal(edges[0].target, 'BaseModel');
}

interface NamedMembers {
  name: string;
  members: readonly string[];
}

interface InheritanceFixture {
  suite: string;
  fixture: string;
  classes: NamedMembers;
  parents: NamedMembers;
}

export function describeInheritanceFixture({
  suite,
  fixture,
  classes,
  parents,
}: InheritanceFixture) {
  describe(suite, () => {
    const result = useDirectoryFixture(fixture);
    it(classes.name, () => {
      assertIncludes(getNodesByLabel(result(), 'Class'), classes.members);
    });
    it(parents.name, () => {
      assertIncludes(edgeSet(getRelationships(result(), 'EXTENDS')), parents.members);
    });
  });
}
