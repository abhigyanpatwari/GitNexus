import { expect, it } from 'vitest';
import { getRelationships, getResolutionOutcomes, useFixture } from './helpers.js';

const source = `package sample

type Item struct{}
func (*Item) Touch() int { return 2 }
func (Item) Look() int { return 3 }
func wrongMap(m map[string]Item) int { return m["key"].Touch() }
func wrongMake() int { m:=make(map[string]Item); return m["key"].Touch() }
func wrongValue(m map[string]Item) func() int { return m["key"].Touch }
func wrongSliceKey() int { xs:=make([]Item,2); return xs[true].Touch() }
func wrongMapKey() int { m:=make(map[string]*Item); return m[0].Touch() }
func slice() int { xs:=make([]Item,2); return xs[1].Touch() }
func pointerMap(m map[string]*Item) int { return m["key"].Touch() }
func madePointer() int { m:=make(map[string]*Item); m["key"]=&Item{}; return m["key"].Touch() }
func valueMethod(m map[string]Item) int { return m["key"].Look() }
func copied(m map[string]Item) int { x:=m["key"];return x.Touch() }
func nested(m map[string][]Item) int { return m["key"][0].Touch() }
func methodValue(m map[string]*Item) func() int { return m["key"].Touch }
`;

const fixture = useFixture(
  'go-indexable-map-receivers',
  { 'main.go': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('checks the key against the made collection and the method against the selected value', () => {
  const graph = fixture();
  const calls = getRelationships(graph, 'CALLS');
  for (const name of ['slice', 'pointerMap', 'madePointer', 'nested'])
    expect(
      calls.some((edge) => edge.source === name && edge.target === 'Touch'),
      name,
    ).toBe(true);
  expect(calls.some((edge) => edge.source === 'valueMethod' && edge.target === 'Look')).toBe(true);
  const reads = getRelationships(graph, 'ACCESSES');
  expect(
    [...calls, ...reads].some((edge) => edge.source === 'copied' && edge.target === 'Touch'),
  ).toBe(true);
  expect(reads.some((edge) => edge.source === 'methodValue' && edge.target === 'Touch')).toBe(true);
  const refused = new Set(
    getResolutionOutcomes(graph).flatMap((outcome) =>
      outcome.kind === 'suppressed' &&
      outcome.reason === 'receiver-unresolved' &&
      outcome.name === 'Touch'
        ? [outcome.range.startLine]
        : [],
    ),
  );
  for (const [index, line] of source.split('\n').entries()) {
    const name = /^func (wrong\w+)\(/.exec(line)?.[1];
    if (!name) continue;
    expect(
      [...calls, ...reads].some((edge) => edge.source === name && edge.target === 'Touch'),
      name,
    ).toBe(false);
    expect(refused.has(index + 1), name).toBe(true);
  }
});
