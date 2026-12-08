package main

type int struct{}
type Outer struct{}

func (int) Touch() string   { return "declared int" }
func (Outer) Touch() string { return "outer" }

func accept(p Outer, ch chan int) string {
	select {
	case p := <-ch:
		return p.Touch()
	default:
		return p.Touch()
	}
}

func main() {
	ch := make(chan int, 1)
	ch <- int{}
	println(accept(Outer{}, ch), accept(Outer{}, ch))
}
