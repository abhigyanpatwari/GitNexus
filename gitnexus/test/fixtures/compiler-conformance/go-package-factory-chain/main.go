package main

import "example.com/factory/pkg"

func fresh() {
	pkg.New().Do()
	pkg.Make[int]().Do()
}

func shadowedByMethod() {
	pkg.Create().Spin()
}

func main() {}

func indirect(key string) {
	pkg.Handlers[key]()
	pkg.Handlers /* indexed */ [key]()
}

func local(pkg struct{ Local map[string]func() }, key string) {
	pkg.Local[key]()
}

func pointer() { pkg.Make[*int]().Do() }
func slice()   { pkg.Make[[]int]().Do() }

func identity[T any](x T) T { return x }
func direct(x int) int      { return identity[int](x) }

var funcs []func(int) int

func indexed(i, x int) int { return funcs[i](x) }
func shadowed(i, x int) int {
	identity := funcs
	return identity[i](x)
}
