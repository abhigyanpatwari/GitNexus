package main

type Base struct{}

func (b *Base) Log(args ...any) {}

type Child struct{ Base }

func (c *Child) Log(name string, args ...any) {}

func main() {
	base := &Base{}
	child := &Child{}
	base.Log("a", 1, 2)
	child.Log("b", 1, 2)
}
