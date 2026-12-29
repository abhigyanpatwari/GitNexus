package main

type Box struct{ size int }

func (b *Box) Size() int { return b.size }

type Pair[K comparable, V any] struct {
	Key   K
	Value V
}

type List[T any] []T

func Convert[T any](v any) T { return v.(T) }

func Join[K comparable, V any](key K, value V) Pair[K, V] { return Pair[K, V]{key, value} }

func Open[T any]() *Box { return &Box{} }

func Collect[T any](items ...T) List[T] { return items }

func Plain(n int) int { return n }

// The brackets of these two select an element, not a type.
var handlers = map[string]func(int) int{"plain": Plain}

var steps = []func(int) int{Plain}
