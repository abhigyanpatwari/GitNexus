package main

type A struct{}

func (A) Who() string { return "A.Who" }

type B struct{}

func (B) Who() string { return "B.Who" }

type Base struct {
	Logger A
	In     A
}

func Logger() B { return B{} }

var In = B{}

type Derived struct{ Base }
type PE struct{ *Base }

func use(v Derived) string {
	x := v.Logger
	return x.Who()
}

func useDirect(v Derived) string {
	return v.Logger.Who()
}

func useVarShort(p PE) string {
	x := p.In
	return x.Who()
}

func useVarSpec(p PE) string {
	var x = p.In
	return x.Who()
}

func useVarDirect(p PE) string {
	return p.In.Who()
}

func main() {
	_ = use(Derived{})
	_ = useDirect(Derived{})
	_ = useVarShort(PE{Base: &Base{}})
	_ = useVarSpec(PE{Base: &Base{}})
	_ = useVarDirect(PE{Base: &Base{}})
}
