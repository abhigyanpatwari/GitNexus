package builtin

type int uint8
type bool uint8
type Item struct{}

func (int) Mark()  {}
func (Item) Mark() {}

func DefinedCount(n int) {
	for ordinal := range n {
		ordinal.Mark()
	}
}

func BuiltinIndex(items []Item) {
	for index := range items {
		index.Mark()
	}
}

func ShadowedBoolean(sequence func(func(Item) bool)) {
	for value := range sequence {
		value.Mark()
	}
}
