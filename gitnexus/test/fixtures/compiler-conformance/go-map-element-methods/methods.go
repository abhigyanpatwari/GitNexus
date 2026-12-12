package addresses

type Address struct{}

func (Address) Value()    {}
func (*Address) Pointer() {}

type P struct{ *Address }
type V struct{ Address }

func mapValue(m map[string]Address)    { m["k"].Value() }
func mapPointer(m map[string]*Address) { m["k"].Pointer() }
func valueSlice(s []Address)           { s[0].Pointer() }
func embeddedPointer(m map[string]P)   { m["k"].Pointer() }
