package main

type int int64
type Alias = int

func (int) Tick() { println("declared int") }

func namesake(n int) {
	for k := range n {
		k.Tick()
	}
}

func aliasOfNamesake(n Alias) {
	for k := range n {
		k.Tick()
	}
}

func main() {
	namesake(1)
	aliasOfNamesake(1)
}
