package main

type Item struct{}
type Bag []Item
type Row [1]Item
type Word string

func (Bag) Count() int  { return 1 }
func (Row) Count() int  { return 1 }
func (Word) Count() int { return 1 }
func badSlice(xs Bag) {
	for k := range xs {
		_ = k.Count()
	}
}
func badArray(xs Row) {
	for k := range xs {
		_ = k.Count()
	}
}
func badString(xs Word) {
	for k := range xs {
		_ = k.Count()
	}
}
func badRune(xs Word) {
	for _, r := range xs {
		_ = r.Count()
	}
}
func main() {}

type Counter int

func (Counter) Tick() {}
func badInteger(n int) {
	for k := range n {
		k.Tick()
	}
}
