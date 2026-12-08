package main

type Item struct{}
type Key struct{}
type Counter int
type Bag []Item
type Row [1]Item
type Word string
type Queue chan Item
type Index map[Key]Item
type Shelf Bag
type Alias = Shelf

func (Item) Visit()    { println("Item.Visit") }
func (Key) Visit()     { println("Key.Visit") }
func (Bag) Count() int { return 1 }
func namedBag(xs Bag) {
	for _, v := range xs {
		v.Visit()
	}
	_ = xs.Count()
}
func namedArray(xs Row) {
	for _, v := range xs {
		v.Visit()
	}
}
func namedString(xs Word) int {
	for k := range xs {
		return k
	}
	return 0
}
func namedChan(xs Queue) {
	for v := range xs {
		v.Visit()
	}
}
func namedMap(xs Index) {
	for k, v := range xs {
		k.Visit()
		v.Visit()
	}
}
func aliasChain(xs Alias) {
	for _, v := range xs {
		v.Visit()
	}
}
func localShape() {
	type Bag [1]Key
	var xs Bag
	for _, v := range xs {
		v.Visit()
	}
}
func (Counter) Tick() { println("Counter.Tick") }
func integerShape(n Counter) {
	for k := range n {
		k.Tick()
	}
}

type CounterAlias = Counter
type OtherCounter Counter

func (OtherCounter) Tick()          { println("OtherCounter.Tick") }
func aliasInteger(n CounterAlias)   { n.Tick() }
func definedInteger(n OtherCounter) { n.Tick() }
func main() {
	localShape()
	integerShape(1)
	aliasInteger(1)
	definedInteger(1)
	namedBag(Bag{{}})
	namedArray(Row{{}})
	println(namedString("a"))
	q := make(Queue, 1)
	q <- Item{}
	close(q)
	namedChan(q)
	namedMap(Index{{}: {}})
	aliasChain(Alias{{}})
}
