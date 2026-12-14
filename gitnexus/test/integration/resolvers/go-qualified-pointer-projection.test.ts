import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

describe('Go method selection on an indexed qualified pointer', () => {
  const result = useFixture(
    'go-qualified-pointer-projection',
    {
      'go.mod': `module example.com/qualified

go 1.24
`,
      'models/item.go': `package models

type Item struct{}
func (Item) Visit() string { return "models.Item" }
`,
      'main.go': `package main

import m "example.com/qualified/models"

type Item struct{}
func (Item) Visit() string { return "local.Item" }

func slice(v []*m.Item) string { return v[0].Visit() }
func mapped(v map[string]*m.Item) string { return v["k"].Visit() }
func array(v [1]*m.Item) string { return v[0].Visit() }
func values(v []m.Item) string { return v[0].Visit() }
func local(v []*Item) string { return v[0].Visit() }
func main() {
    p := new(m.Item)
    println(slice([]*m.Item{p}), mapped(map[string]*m.Item{"k":p}), array([1]*m.Item{p}), values([]m.Item{*p}), local([]*Item{{}}))
}
`,
    },
    { skipGraphPhases: true },
  );

  it.each([
    ['slice', 'models/item.go'],
    ['mapped', 'models/item.go'],
    ['array', 'models/item.go'],
    ['values', 'models/item.go'],
    ['local', 'main.go'],
  ])('binds %s to the declaration in %s', (caller, file) => {
    const source = `Function:main.go:${caller}`;
    const relations = getRelationships(result(), 'CALLS').filter(
      (edge) => edge.rel.sourceId === source && edge.target === 'Visit',
    );
    expect(relations.map((edge) => edge.rel.targetId)).toEqual([`Method:${file}:Item.Visit#0`]);
  });
});

describe('Go method sets on additional pointer indirection', () => {
  const result = useFixture(
    'go-invalid-pointer-projection',
    {
      'go.mod': `module example.com/qualified

go 1.24
`,
      'models/item.go': `package models

type Item struct{}
func (Item) Visit() {}
type Shape interface{ Visit() }
`,
      'main.go': `package main
import m "example.com/qualified/models"
func double(v []**m.Item) { v[0].Visit() }
func iface(v []*m.Shape) { v[0].Visit() }
func main() {}
`,
    },
    { skipGraphPhases: true },
  );

  it.each([
    ['double', 3],
    ['iface', 4],
  ] as const)('declines %s without borrowing a method', (caller, line) => {
    const graph = result();
    const source = `Function:main.go:${caller}`;
    for (const kind of ['CALLS', 'ACCESSES']) {
      const targets = getRelationships(graph, kind).filter(
        (edge) => edge.rel.sourceId === source && edge.target === 'Visit',
      );
      expect(targets).toEqual([]);
    }
    expect(graph.resolutionOutcomes).toContainEqual(
      expect.objectContaining({
        kind: 'suppressed',
        siteKind: 'call',
        reason: 'receiver-unresolved',
        name: 'Visit',
        filePath: 'main.go',
        candidateIds: [],
        range: expect.objectContaining({ startLine: line }),
      }),
    );
  });
});
