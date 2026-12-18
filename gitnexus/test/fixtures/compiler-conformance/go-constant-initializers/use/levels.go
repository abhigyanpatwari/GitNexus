package use

import (
	unit "example.org/initializers/measure"
	"example.org/initializers/relay"
)

func Negative() int            { return unit.Negative.Mark() }
func Positive() int            { return unit.Positive.Mark() }
func Spaced() int              { return unit.Spaced.Mark() }
func Commented() int           { return unit.Commented.Mark() }
func Repeated() int            { return unit.RepeatedPositive.Mark() }
func ViaRelay() int            { x := relay.Imported; return x.Mark() }
func Annotated() int           { var x = relay.Explicit; return x.Mark() }
func Variable() int            { var x = unit.Current; return x.Mark() }
func Convert(x int) unit.Level { return unit.Level(x) }
func Converted(x int) int      { return unit.Level(x).Mark() }

func Generic() int {
	var boxed = unit.Box[int]{}
	return boxed.Count()
}

func Slice() int {
	levels := make([]unit.Level, 1)
	return levels[0].Mark()
}

func Map() int {
	levels := make(map[int]unit.Level)
	return levels[0].Mark()
}

func Invoke(x int) int { return relay.Level(x) }

func ReadFromCall(next func() unit.Box[int]) int {
	var item = next().Item
	return item
}

func Label() string { return unit.Name.Text() }
func Active() bool  { return unit.Active.Enabled() }
func Half() float64 { return unit.Half.Read() }

func ConvertGeneric(x struct{ Item int }) unit.Box[int] { return unit.Box[int](x) }
func InvokeGeneric(x int) int                           { return unit.Identity[int](x) }
