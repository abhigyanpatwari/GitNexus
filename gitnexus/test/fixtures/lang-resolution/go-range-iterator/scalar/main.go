package main

type Item struct{}

func (Item) Visit() {}
func mixed(n Item, seq func(func(float64, Item) bool)) {
	for n, v := range seq {
		n.Visit()
		v.Visit()
	}
}
func main() {}
