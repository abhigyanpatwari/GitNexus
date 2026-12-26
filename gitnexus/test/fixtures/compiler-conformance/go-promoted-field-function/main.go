package main

type A struct{}

func (A) Who() string { return "A.Who" }

type B struct{ A }

func (B) Who() string { return "B.Who" }
func Who() B          { return B{} }

type Holder struct{ Who A }
type Envelope struct{ Holder }

func use(v Envelope) string       { w := v.Who; return w.Who() }
func useDirect(v Envelope) string { return v.Who.Who() }
func main() {
	if use(Envelope{}) != "A.Who" || useDirect(Envelope{}) != "A.Who" || Who().Who() != "B.Who" {
		panic("wrong method")
	}
}
