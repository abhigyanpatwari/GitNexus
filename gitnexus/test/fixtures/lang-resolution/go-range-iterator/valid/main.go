package main

type Key struct{}
type Item struct{}

func (Key) Visit()  { println("Key.Visit") }
func (Item) Visit() { println("Item.Visit") }

type Sequence func(func(Item) bool)
type Alias = Sequence
type Pairs[K, V any] func(func(K, V) bool)

func named(v Key, seq Alias) {
	v.Visit()
	for v := range seq {
		v.Visit()
	}
	v.Visit()
}
func pairs(seq Pairs[Key, Item]) {
	for k, v := range seq {
		k.Visit()
		v.Visit()
	}
}
func direct(seq func(yield func(left, right Item) (again bool))) {
	for _, v := range seq {
		v.Visit()
	}
}
func main() {
	named(Key{}, func(yield func(Item) bool) { yield(Item{}) })
	pairs(func(yield func(Key, Item) bool) { yield(Key{}, Item{}) })
	direct(func(yield func(Item, Item) bool) { yield(Item{}, Item{}) })
}
