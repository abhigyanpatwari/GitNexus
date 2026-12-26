package main

import "example.com/selectors/foreign"

func Entry() foreign.B { return foreign.B{} }
func Echo() string     { return "package" }

type Value struct{ foreign.Base }
type Pointer struct{ *foreign.Base }
type Shadow struct {
	Value
	Entry foreign.B
}

func (Shadow) Echo() string { return "Shadow.Echo" }

type Layer struct{ Shadow }
type Generic struct{ foreign.Generic[int] }

func byValue(v Value) string         { x := v.Entry; return x.Who() }
func byPointer(v Pointer) string     { x := v.Entry; return x.Who() }
func byMethod(v Value) string        { return v.Echo() }
func direct(v Shadow) string         { return v.Entry.Who() }
func inherited(v Layer) string       { x := v.Entry; return x.Who() }
func byNearest(v Layer) string       { return v.Echo() }
func genericField(v Generic) string  { x := v.Entry; return x.Who() }
func genericMethod(v Generic) string { return v.Echo() }

func main() {
	if byValue(Value{}) != "A" || byPointer(Pointer{&foreign.Base{}}) != "A" || byMethod(Value{}) != "Base.Echo" || direct(Shadow{}) != "B" || inherited(Layer{}) != "B" || byNearest(Layer{}) != "Shadow.Echo" || genericField(Generic{}) != "A" || genericMethod(Generic{}) != "Generic.Echo" {
		panic("wrong selector")
	}
}
