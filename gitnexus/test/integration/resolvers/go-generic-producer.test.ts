import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

const source = `package main

type T struct{}
type Item struct{}

func (T) Visit()    { println("T.Visit") }
func (Item) Visit() { println("Item.Visit") }

type Bag[T any] []T

func bagOf[T any](item T) Bag[T] { return Bag[T]{item} }
func caller() {
	for _, v := range bagOf(Item{}) {
		v.Visit()
	}
}
func main() { caller() }
`;

const argumentsSource = `package main

type T struct{}
type Item struct{}

func (T) Visit()    { println("T.Visit") }
func (Item) Visit() { println("Item.Visit") }

type Bag[T any] []T

func bagOf[T any](value T) Bag[T] { return Bag[T]{value} }
func empty[T any]() Bag[T]        { return make(Bag[T], 1) }
func declared() Bag[Item]         { return Bag[Item]{{}} }
func parameter(value Item) {
	for _, v := range bagOf(value) {
		v.Visit()
	}
}
func explicit() {
	for _, v := range empty[Item]() {
		v.Visit()
	}
}
func written() {
	for _, v := range declared() {
		v.Visit()
	}
}
func main() { parameter(Item{}); explicit(); written() }
`;

const nested = `package main

type T struct{}
type Item struct{}

func (T) Visit()    { println("T.Visit") }
func (Item) Visit() { println("Item.Visit") }

type Bag[T any] []T

func bagOf[T any](v T) Bag[T] { return Bag[T]{v} }
func identity[T any](v T) T   { return v }
func nested() {
	for _, v := range bagOf(identity(Item{})) {
		v.Visit()
	}
}
func main() { nested() }
`;

const open = `package main

type T struct{}

func (T) Visit() {}

type Bag[T any] []T

func bagOf[T any](value T) Bag[T] { return Bag[T]{value} }
func open[T any](value T) {
	for _, v := range bagOf(value) {
		v.Visit()
	}
}
func main() {}
`;

const explicitOpen = `package main

type T struct{}

func (T) Visit() {}

type Bag[T any] []T

func empty[T any]() Bag[T]        { return make(Bag[T], 1) }
func bagOf[T any](value T) Bag[T] { return Bag[T]{value} }
func openExplicit[T any]() {
	for _, v := range empty[T]() {
		v.Visit()
	}
}
func localAlias[T any](value T) {
	alias := value
	for _, v := range bagOf(alias) {
		v.Visit()
	}
}
func main() {}
`;

const rejectedIndex = `package main

type T struct{}
type Item struct{}

func (T) Visit() {}
func (Item) Visit() {}

type Bag[T any] []T

func plain() Bag[T] { return nil }
func plainIndex() {
	for _, v := range plain[Item]() {
		v.Visit()
	}
}
func valueIndex(fs []int, Item int) {
	for _, v := range fs[Item]() {
		v.Visit()
	}
}
func main() {}
`;

const indexedCallable = `package main

type T struct{}
type Item struct{}

func (T) Visit()    { println("T.Visit") }
func (Item) Visit() { println("Item.Visit") }

type Bag[T any] []T

func elements() Bag[Item] { return Bag[Item]{{}} }
func indexedCallable(fs []func() Bag[Item], Item int) {
	for _, v := range fs[Item]() {
		v.Visit()
	}
}
func main() { indexedCallable([]func() Bag[Item]{elements}, 0) }
`;

const shadowedType = `package main

type Item struct{}

func (Item) Visit() {}

type Bag[T any] []T

func empty[T any]() Bag[T] { return nil }
func namedValue(Item int) {
	for _, v := range empty[Item]() {
		v.Visit()
	}
}
func main() {}
`;

const callableDeclaration = `package main

type Item struct{}

func (Item) Visit() {}

type Bag[T any] []T

func ordinary(ordinary []func() Bag[Item]) Bag[Item] { return nil }
func rejected() {
	for _, v := range ordinary[Item]() {
		v.Visit()
	}
}
func main() {}
`;

const method = `package main

type T struct{}
type Item struct{}

func (T) Visit()    { println("T.Visit") }
func (Item) Visit() { println("Item.Visit") }

type Bag[T any] []T
type Holder[T any] struct{ value T }

func (h Holder[T]) Items() Bag[T] { return Bag[T]{h.value} }
func method(h Holder[Item]) {
	for _, v := range h.Items() {
		v.Visit()
	}
}
func main() { method(Holder[Item]{}) }
`;

const across = `package main

import "example.com/producer/shapes"

type Item struct{}

func (Item) Visit() { println("main.Item.Visit") }
func across() {
	for _, v := range shapes.Of(Item{}) {
		v.Visit()
	}
}
func main() { across() }
`;

const shapes = `package shapes

type T struct{}

func (T) Visit() { println("shapes.T.Visit") }

type Bag[T any] []T

func Of[T any](v T) Bag[T] { return Bag[T]{v} }
`;

describe('Go range over an instantiated generic call result', () => {
  const graph = useFixture(
    'go-generic-producer',
    {
      'main.go': source,
      'arguments/main.go': argumentsSource,
      'open/main.go': open,
      'explicit-open/main.go': explicitOpen,
      'rejected-index/main.go': rejectedIndex,
      'callable-index/main.go': indexedCallable,
      'shadowed-type/main.go': shadowedType,
      'callable-declaration/main.go': callableDeclaration,
      'nested/main.go': nested,
      'method/main.go': method,
      'across/main.go': across,
      'shapes/types.go': shapes,
      'go.mod': 'module example.com/producer\n\ngo 1.24\n',
    },
    { skipGraphPhases: true },
  );

  it.each([
    ['caller', 'main.go'],
    ['parameter', 'arguments/main.go'],
    ['explicit', 'arguments/main.go'],
    ['written', 'arguments/main.go'],
    ['method', 'method/main.go'],
    ['across', 'across/main.go'],
    ['nested', 'nested/main.go'],
    ['indexedCallable', 'callable-index/main.go'],
  ])('selects the concrete element method in %s', (caller, file) => {
    const calls = getRelationships(graph(), 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === 'Visit',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([`Method:${file}:Item.Visit#0`]);
  });

  it('selects the method on the declared generic receiver', () => {
    const calls = getRelationships(graph(), 'CALLS').filter(
      (edge) => edge.source === 'method' && edge.target === 'Items',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([
      'Method:method/main.go:Holder[T].Items#0',
    ]);
  });

  it.each([
    ['open', 'open/main.go', 12],
    ['openExplicit', 'explicit-open/main.go', 13],
    ['localAlias', 'explicit-open/main.go', 19],
    ['plainIndex', 'rejected-index/main.go', 14],
    ['valueIndex', 'rejected-index/main.go', 19],
    ['namedValue', 'shadowed-type/main.go', 12],
    ['rejected', 'callable-declaration/main.go', 12],
  ] as const)('records an untyped range result in %s', (caller, file, line) => {
    const result = graph();
    for (const kind of ['CALLS', 'ACCESSES']) {
      expect(
        getRelationships(result, kind).filter(
          (edge) => edge.source === caller && edge.target === 'Visit',
        ),
      ).toEqual([]);
    }
    for (const siteKind of ['call', 'read']) {
      expect(result.resolutionOutcomes).toContainEqual(
        expect.objectContaining({
          kind: 'suppressed',
          reason: 'receiver-type-unresolved',
          declineDetail: 'untyped-binder',
          filePath: file,
          siteKind,
          name: 'Visit',
          range: expect.objectContaining({ startLine: line, startCol: 2 }),
        }),
      );
    }
  });
});
