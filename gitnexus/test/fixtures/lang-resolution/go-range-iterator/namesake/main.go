package main

type int struct{}

func (int) Visit() { println("declared int.Visit") }

type Seq func(func(int) bool)

func named(seq Seq) {
	for n := range seq {
		n.Visit()
	}
}
func main() { named(func(yield func(int) bool) { yield(int{}) }) }
