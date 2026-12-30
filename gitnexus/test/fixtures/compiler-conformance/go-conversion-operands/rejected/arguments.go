package rejected

import "example.org/operands/numeric"

func NegativeUnsigned() int            { return numeric.Byte(-1).Value() }
func AboveMaximum() int                { return numeric.Byte(256).Value() }
func Fraction() int                    { return numeric.Byte(1.5).Value() }
func NonNumeric(s string) int          { return numeric.Byte(s).Value() }
func Missing() int                     { return numeric.Byte(missing).Value() }
func Generic[byte ~string](s byte) int { return numeric.Byte(s).Value() }
func Temporary(v int) int              { return numeric.Byte(v).Pointer() }

// A receiver type argument is a new type parameter in each method declaration.
type Box[T ~string] struct{}

func (Box[byte]) ValueReceiver(s byte) int    { return numeric.Byte(s).Value() }
func (*Box[byte]) PointerReceiver(s byte) int { return numeric.Byte(s).Value() }
func WrongArity() int                         { return numeric.Byte(1, 2).Value() }

// Neither a pointer nor a slice is convertible to its underlying element's integer type.
func PointerArgument(x *byte) int { return numeric.Byte(x).Value() }
func SliceArgument(x []byte) int  { return numeric.Byte(x).Value() }
