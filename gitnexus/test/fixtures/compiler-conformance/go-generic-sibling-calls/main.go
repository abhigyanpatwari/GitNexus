package main

import "example.com/generic/codec"

type User struct{ Name string }

func oneArgument(v any) {
	_ = Convert[int](v)
	_ = Convert[User](v).Name
	_ = Convert[*User](v)
	_ = Convert[[]User](v)
	_ = Convert[map[string]User](v)
	_ = Convert[codec.Format](v)
	_ = Convert[Pair[string, int]](v)
	_ = Convert[func(int) int](v)
}

func severalArguments() {
	_ = Join[string, int]("a", 1)
	_ = Join[string]("a", 1)
	_ = Join("a", 1)
	_ = Collect[int]()
	_ = Collect[int](1, 2, 3)
	_ = Collect[int]([]int{1, 2}...)
}

func positions(v any) int {
	go Open[int]()
	defer Open[string]()
	func() { _ = Convert[int](v) }()
	if Convert[bool](v) {
		return Open[User]().Size()
	}
	return len(Convert[string](Convert[any](v)))
}

func spacing(v any) {
	_ = Convert /* the type */ [int](v)
	_ = Join[
		string,
		int,
	]("a", 1)
}

func otherPackage(data string) {
	_ = codec.Decode[User](data)
	_ = codec.Default()
}

// A type of a sibling file is converted, not called.
func conversion(items []int) { _ = List[int](items) }

func elements(name string) int { return handlers[name](1) + steps[0](2) }

// A local name hides the function of the sibling file.
func hiddenByVariable() int {
	Convert := []func(int) int{Plain}
	return Convert[0](1)
}

func hiddenByParameter(Open map[string]func()) { Open["x"]() }

func hiddenLater(v any) {
	_ = Convert[int](v)
	Convert := map[int]func(any){}
	Convert[1](v)
}

func main() {
	oneArgument(nil)
	severalArguments()
	positions(nil)
	spacing(nil)
	otherPackage("")
	conversion(nil)
	elements("plain")
	hiddenByVariable()
	hiddenByParameter(nil)
	hiddenLater(nil)
}
