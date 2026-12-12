package operands

import "example.org/operands/numeric"

type Count int8

func (v Count) Value() int { return int(v) }

func FromParameter(v uint64) int { return Count(v).Value() }
func FromImported(v byte) int    { return numeric.Byte(v).Value() }
func FromUnicode(数 rune) int     { return Count(数).Value() }
func FromMinimum() int           { return Count(-128).Value() }
func FromMaximum() int           { return numeric.Byte(255.000).Value() }
func FromMultiline(v int16) int {
	return Count(
		v,
	).Value()
}

func FromByteAlias() int { return numeric.Octet(255).Code() }

type Factory struct{}

func (Factory) Byte(v int) Count   { return Count(v) }
func Shadow(numeric Factory) Count { return numeric.Byte(2) }

func GenericKeep[T ~string](x uint8) int { return numeric.Byte(x).Value() }

type Pair[A, B any] struct{}

func (*Pair[A, B]) UseUint(x uint8) int { return numeric.Byte(x).Value() }

func input() int16      { return 42 }
func FromFunction() int { return Count(input()).Value() }
