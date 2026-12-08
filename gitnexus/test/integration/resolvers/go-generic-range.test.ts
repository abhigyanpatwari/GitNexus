import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

const selection = `package main

type Item struct{}
type Key struct{}
type T struct{}

func (Item) Visit() { println("Item.Visit") }
func (Key) Visit()  { println("Key.Visit") }
func (T) Visit()    { println("T.Visit") }

type Bag[T any] []T
type Table[K comparable, V any] map[K]V
type Reversed[V any, K comparable] = Table[K, V]
type Items = Bag[Item]

func slice(xs Bag[Item]) {
	for _, v := range xs {
		v.Visit()
	}
}
func concreteT(xs Bag[T]) {
	for _, v := range xs {
		v.Visit()
	}
}
func table(xs Table[Key, Item]) {
	for k, v := range xs {
		k.Visit()
		v.Visit()
	}
}
func reversed(xs Reversed[Item, Key]) {
	for k, v := range xs {
		k.Visit()
		v.Visit()
	}
}
func fixed(xs Items) {
	for _, v := range xs {
		v.Visit()
	}
}
func main() {
	slice(Bag[Item]{{}})
	concreteT(Bag[T]{{}})
	table(Table[Key, Item]{{}: {}})
	reversed(Reversed[Item, Key]{{}: {}})
	fixed(Items{{}})
}
`;

const open = `package main

type T struct{}

func (T) Visit() {}

type Bag[T any] []T

func open[T any](xs Bag[T]) {
	for _, v := range xs {
		v.Visit()
	}
}
func main() {}
`;

const invalid = `package main

type Item struct{}
type T struct{}

func (T) DecoyOnly() {}

type Bag[T any] []T

func rejected(xs Bag[Item]) {
	for _, v := range xs {
		v.DecoyOnly()
	}
}
func main() {}
`;

const pointer = `package main

type Item struct{}

func (Item) Visit() {}

type Holder[T any] *[]T

func pointer(xs Holder[Item]) {
	for _, x := range xs {
		x.Visit()
	}
}
func main() {}
`;

const array = `package main

type Item struct{}

func (Item) Visit() { println("Item.Visit") }

type Holder[T any] *[1]T

func array(xs Holder[Item]) {
	for _, x := range xs {
		x.Visit()
	}
}
func main() { array(&[1]Item{{}}) }
`;

const cross = `package main

import "example.com/genericrange/shapes"

type Fixed struct{}
type Item struct{}

func (Fixed) Visit() { println("main.Fixed.Visit") }
func (Item) Visit()  { println("main.Item.Visit") }
func key(xs shapes.Alias[Item]) {
	for k := range xs {
		k.Visit()
	}
}
func value(xs shapes.Alias[Item]) {
	for _, v := range xs {
		v.Visit()
	}
}
func main() { xs := shapes.Alias[Item]{{}: {}}; key(xs); value(xs) }
`;

const shapes = `package shapes

type Fixed struct{}

func (Fixed) Visit() { println("shapes.Fixed.Visit") }

type Mixed[T any] map[Fixed]T
type Alias[T any] = Mixed[T]
`;

describe('Go instantiated named range types', () => {
  const graph = useFixture(
    'go-generic-range',
    {
      'go.mod': 'module example.com/genericrange\n\ngo 1.24\n',
      'shapes/types.go': shapes,
      'cross/main.go': cross,
      'valid/main.go': selection,
      'open/main.go': open,
      'invalid/main.go': invalid,
      'pointer/main.go': pointer,
      'array/main.go': array,
    },
    { skipGraphPhases: true },
  );

  it.each([
    ['slice', ['Item']],
    ['concreteT', ['T']],
    ['table', ['Key', 'Item']],
    ['reversed', ['Key', 'Item']],
    ['fixed', ['Item']],
  ] as const)('selects the instantiated key and element methods in %s', (caller, owners) => {
    const calls = getRelationships(graph(), 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === 'Visit',
    );
    expect(new Set(calls.map((edge) => edge.rel.targetId))).toEqual(
      new Set(owners.map((owner) => `Method:valid/main.go:${owner}.Visit#0`)),
    );
  });

  it('projects an element through a pointer to a fixed-size array', () => {
    const calls = getRelationships(graph(), 'CALLS').filter(
      (edge) => edge.source === 'array' && edge.target === 'Visit',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual(['Method:array/main.go:Item.Visit#0']);
  });

  it.each([
    ['key', 'Method:shapes/types.go:Fixed.Visit#0'],
    ['value', 'Method:cross/main.go:Item.Visit#0'],
  ])('anchors the imported map %s in the package that declared its type', (caller, owner) => {
    const calls = getRelationships(graph(), 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === 'Visit',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([owner]);
  });

  it.each([
    ['open', 'Visit', 'open/main.go'],
    ['rejected', 'DecoyOnly', undefined],
    ['pointer', 'Visit', 'pointer/main.go'],
  ] as const)(
    'refuses a selector outside the element method set in %s',
    (caller, method, untypedFile) => {
      const result = graph();
      for (const kind of ['CALLS', 'ACCESSES']) {
        expect(
          getRelationships(result, kind).filter(
            (edge) => edge.source === caller && edge.target === method,
          ),
        ).toEqual([]);
      }
      if (untypedFile === undefined) return;
      for (const siteKind of ['call', 'read']) {
        expect(result.resolutionOutcomes).toContainEqual(
          expect.objectContaining({
            kind: 'suppressed',
            reason: 'receiver-type-unresolved',
            declineDetail: 'untyped-binder',
            filePath: untypedFile,
            name: method,
            siteKind,
            range: expect.objectContaining({ startLine: 11, startCol: 2 }),
          }),
        );
      }
    },
  );
});
