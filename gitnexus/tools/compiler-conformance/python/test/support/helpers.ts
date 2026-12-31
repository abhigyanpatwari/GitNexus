import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PipelineResult } from '../../../../../dist/types/pipeline.js';
import { ordered } from '../../support/ordered.mjs';
import {
  assertIncludes,
  assertOneObject,
  assertOneString,
  edgeSet,
  getNodesByLabel,
} from '../../support/fixtures.js';
import { assertMethodDeclaration } from '../../support/method-declaration.js';
import {
  assertUserAndRepoDefinitions,
  assertUserExtendsBaseModel,
} from '../../support/model-assertions.js';
import { assertStaticPublications } from '../../support/static-publications.js';

// These checks run each shared assertion helper against passing and mutated inputs,
// so a helper that stopped asserting would fail here.
interface FakeNode {
  id: string;
  label: string;
  properties: Record<string, unknown>;
}
interface FakeEdge {
  id: string;
  type: string;
  sourceId: string;
  targetId: string;
}

function fakeResult(nodes: FakeNode[], edges: FakeEdge[] = []): PipelineResult {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const graph = {
    nodes,
    getNode: (id: string) => byId.get(id),
    forEachNode: (visit: (node: FakeNode) => void) => nodes.forEach(visit),
    iterRelationships: () => edges,
    iterRelationshipsByType: (type: string) => edges.filter((edge) => edge.type === type),
  };
  return { graph, resolutionOutcomes: [] } as unknown as PipelineResult;
}

const node = (id: string, label: string, name: string, properties = {}): FakeNode => ({
  id,
  label,
  properties: { name, ...properties },
});
const edge = (type: string, sourceId: string, targetId: string): FakeEdge => ({
  id: `rel:${type}:${sourceId}->${targetId}`,
  type,
  sourceId,
  targetId,
});

const userAndRepo = [
  node('c:User', 'Class', 'User'),
  node('c:Repo', 'Class', 'Repo'),
  node('m:User.save', 'Method', 'save'),
  node('m:Repo.save', 'Method', 'save'),
];
const ownership = [
  edge('HAS_METHOD', 'c:User', 'm:User.save'),
  edge('HAS_METHOD', 'c:Repo', 'm:Repo.save'),
];

describe('ordered', () => {
  it('sorts by code unit without changing its input', () => {
    const input = ['a', 'B', 'b'];
    assert.deepEqual(ordered(input), ['B', 'a', 'b']);
    assert.deepEqual(input, ['a', 'B', 'b']);
  });
});

describe('assertIncludes', () => {
  const actual = [{ name: 'a', extra: 1 }, { name: 'b', extra: 2 }, 'plain'];
  it('finds an item at the first and at a later position', () => {
    assertIncludes(actual, [{ name: 'a' }]);
    assertIncludes(actual, [{ name: 'b' }]);
    assertIncludes(actual, ['plain']);
  });
  it('requires every expected item, in any order', () => {
    assertIncludes(actual, ['plain', { name: 'a' }, { name: 'b', extra: 2 }]);
    assert.throws(() => assertIncludes(actual, [{ name: 'a' }, { name: 'missing' }]));
  });
  it('rejects a missing item, a different property value and an empty actual array', () => {
    assert.throws(() => assertIncludes(actual, ['absent']));
    assert.throws(() => assertIncludes(actual, [{ name: 'a', extra: 2 }]));
    assert.throws(() => assertIncludes([], ['plain']));
  });
});

describe('assertOneObject and assertOneString', () => {
  it('require exactly one subset match', () => {
    assertOneObject([{ a: 1, b: 2 }], { a: 1 });
    assert.throws(() => assertOneObject([], { a: 1 }));
    assert.throws(() => assertOneObject([{ a: 1 }, { a: 1 }], { a: 1 }));
    assert.throws(() => assertOneObject([{ a: 2 }], { a: 1 }));
    assertOneString(['has needle inside'], 'needle');
    assertOneString(['has needle inside'], /needle \w+/);
    assert.throws(() => assertOneString([], 'needle'));
    assert.throws(() => assertOneString(['needle', 'needle'], 'needle'));
    assert.throws(() => assertOneString(['hay'], 'needle'));
    assert.throws(() => assertOneString(['hay'], /needle/));
  });
});

describe('edgeSet', () => {
  it('orders source and target pairs', () => {
    assert.deepEqual(
      edgeSet([
        { source: 'b', target: 'c' },
        { source: 'a', target: 'z' },
      ]),
      ['a → z', 'b → c'],
    );
  });
});

describe('assertMethodDeclaration', () => {
  const method = node('Method:a.py:C.run#0', 'Method', 'run', {
    filePath: 'a.py',
    startLine: 2,
    startColumn: 4,
  });
  const expected = { file: 'a.py', line: 3, column: 4, name: 'run', id: 'Method:a.py:C.run#0' };
  it('accepts the declared identity and rejects every differing coordinate', () => {
    const result = fakeResult([method]);
    assertMethodDeclaration(result, expected);
    assertMethodDeclaration(result, { ...expected, id: /^Method:a\.py:C\.run#\d$/ });
    for (const mutation of [
      { line: 4 },
      { column: 5 },
      { file: 'b.py' },
      { id: 'Method:a.py:C.other#0' },
      { id: /other/ },
    ])
      assert.throws(() => assertMethodDeclaration(result, { ...expected, ...mutation }));
    assert.throws(() => assertMethodDeclaration(result, { ...expected, name: 'other' }));
  });
  it('rejects two declarations at one position and a node that is not a method', () => {
    assert.throws(() =>
      assertMethodDeclaration(fakeResult([method, { ...method, id: 'x' }]), expected),
    );
    assert.throws(() =>
      assertMethodDeclaration(fakeResult([{ ...method, label: 'Function' }]), expected),
    );
  });
});

describe('shared model assertions', () => {
  it('accept one save method owned by each of User and Repo', () => {
    assertUserAndRepoDefinitions(fakeResult(userAndRepo, ownership));
  });
  it('reject two save methods on one class, a missing owner and a missing class', () => {
    const sameOwner = [
      edge('HAS_METHOD', 'c:User', 'm:User.save'),
      edge('HAS_METHOD', 'c:User', 'm:Repo.save'),
    ];
    assert.throws(() => assertUserAndRepoDefinitions(fakeResult(userAndRepo, sameOwner)));
    assert.throws(() =>
      assertUserAndRepoDefinitions(fakeResult(userAndRepo, ownership.slice(0, 1))),
    );
    assert.throws(() => assertUserAndRepoDefinitions(fakeResult(userAndRepo, [])));
    assert.throws(() => assertUserAndRepoDefinitions(fakeResult(userAndRepo.slice(1), ownership)));
    assert.throws(() =>
      assertUserAndRepoDefinitions(fakeResult(userAndRepo.slice(0, 3), ownership)),
    );
  });
  it('requires the single EXTENDS edge from User to BaseModel', () => {
    const classes = [...userAndRepo, node('c:BaseModel', 'Class', 'BaseModel')];
    assertUserExtendsBaseModel(fakeResult(classes, [edge('EXTENDS', 'c:User', 'c:BaseModel')]));
    assert.throws(() => assertUserExtendsBaseModel(fakeResult(classes, [])));
    assert.throws(() =>
      assertUserExtendsBaseModel(fakeResult(classes, [edge('EXTENDS', 'c:Repo', 'c:BaseModel')])),
    );
    assert.throws(() =>
      assertUserExtendsBaseModel(
        fakeResult(classes, [
          edge('EXTENDS', 'c:User', 'c:BaseModel'),
          edge('EXTENDS', 'c:Repo', 'c:BaseModel'),
        ]),
      ),
    );
  });
  it('names classes through the graph label helper', () => {
    assert.deepEqual(getNodesByLabel(fakeResult(userAndRepo), 'Class'), ['Repo', 'User']);
  });
});

describe('assertStaticPublications', () => {
  const caller = 'Function:app/main.py:boot';
  const nodes = [node(caller, 'Function', 'boot', { filePath: 'app/main.py' })];
  function withoutReceipts(check: () => void) {
    const saved = process.env.GITNEXUS_PYTHON_STATIC_RECEIPTS;
    delete process.env.GITNEXUS_PYTHON_STATIC_RECEIPTS;
    try {
      check();
    } finally {
      if (saved !== undefined) process.env.GITNEXUS_PYTHON_STATIC_RECEIPTS = saved;
    }
  }
  it('accepts a site that publishes no edge and rejects one that publishes an edge', () => {
    withoutReceipts(() => {
      assertStaticPublications('inline/vendored-django', fakeResult(nodes));
      const published = {
        ...edge('CALLS', caller, 'Function:app/other.py:target'),
        id: `rel:CALLS:${caller}->Function:app/other.py:target:4:4:4:13`,
      };
      assert.throws(() =>
        assertStaticPublications('inline/vendored-django', fakeResult(nodes, [published])),
      );
      assert.throws(() => assertStaticPublications('inline/vendored-django', fakeResult([])));
    });
  });
});
