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

type Source struct{}

func makeMap() map[string]Address            { return nil }
func (Source) Values() map[string]Address    { return nil }
func (Source) Pointers() map[string]*Address { return nil }
func fromFactory()                           { makeMap()["k"].Value() }
func fromValue(s Source)                     { s.Values()["k"].Value() }
func fromPointer(s Source)                   { s.Pointers()["k"].Pointer() }

func arrayPointer() *[2]Address { return nil }
func fromArrayPointer()         { arrayPointer()[0].Pointer() }

func pointerResult() *Address { return nil }
func valueResult() Address    { return Address{} }
func onPointer()              { pointerResult().Pointer() }
func onValue()                { valueResult().Value() }

// Keep the space after * to exercise the original type spelling.
type Holder struct{ P * Address }

func viaField(m map[string]Holder) { m["k"].P.Pointer() }

func commentedMap(m map /* key */ [string]Address) { m["k"].Value() }
