package rejected

import (
	"example.org/initializers/grouped"
	unit "example.org/initializers/measure"
	"example.org/initializers/relay"
	"example.org/initializers/zrejected/overflow"
)

const Duplicate = unit.Negative
const Duplicate = unit.Positive
const Hidden = unit.small

func Untyped() int {
	var x = relay.Colliding
	return x.Mark()
}

func OutOfRange() int { return overflow.TooLow.Mark() }

const Left, Missing = unit.Level(3)

func InvalidShort(dst struct{ Items []unit.Level }) {
	_ := unit.Current
	dst.Items := make([]unit.Level, 1)
}

func FirstDeclaration() int { return grouped.Again.Mark() }
