package main

type Outer struct{}
type Item struct{}
type Flag struct{}

func (Outer) Bad()  {}
func (Flag) Check() {}
func badFlag(ok Flag, in chan Item) {
	select {
	case _, ok := <-in:
		ok.Check()
	default:
		ok.Check()
	}
}
func badChannel(p Outer, out chan<- Item) {
	select {
	case p := <-out:
		p.Bad()
	default:
		p.Bad()
	}
}
func badElement(p Outer, in chan int) {
	select {
	case p := <-in:
		p.Bad()
	default:
		p.Bad()
	}
}
func main() {}
