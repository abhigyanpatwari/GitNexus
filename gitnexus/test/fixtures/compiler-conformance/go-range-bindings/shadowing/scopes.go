package shadows

type Item struct{}
type Key struct{}
type Stream chan Item

func (Item) Mark() {}
func (Key) Mark()  {}

func Local(outer Stream) {
	type Stream chan Key
	var inner Stream
	for value := range inner {
		value.Mark()
	}
	for prior := range outer {
		prior.Mark()
	}
	{
		type Stream chan Item
		var sibling Stream
		for other := range sibling {
			other.Mark()
		}
	}
}

func make(Item) []Key { return nil }
func ShadowedMake() {
	value := Item{}
	for _, fromFunction := range make(value) {
		fromFunction.Mark()
	}
}

func LocalPredeclared() {
	type int chan Key
	var source int
	for element := range source {
		element.Mark()
	}
}
