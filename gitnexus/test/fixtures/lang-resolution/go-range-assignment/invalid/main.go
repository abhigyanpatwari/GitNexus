package main

type Action interface{ Visit() }
type Item struct{}

func (Item) Visit()    {}
func (Item) OnlyItem() {}
func badNamed(x Action, values []Item) {
	for _, x = range values {
		x.OnlyItem()
	}
}
func badAnonymous(x interface{ Visit() }, values []Item) {
	for _, x = range values {
		x.OnlyItem()
	}
}
func main() {}
