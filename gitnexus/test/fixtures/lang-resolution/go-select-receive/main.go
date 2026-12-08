package main

type Outer struct{}
type Item struct{}
type Alternate struct{}
type Flag struct{}
type Inbox <-chan Item
type Holder struct{ Queue Inbox }

func (Outer) Touch() string     { return "outer " }
func (Item) Touch() string      { return "item " }
func (Alternate) Touch() string { return "alternate " }
func (Outer) Before() string    { return "before " }
func (Outer) After() string     { return "after " }
func (Outer) Default() string   { return "default " }
func (Flag) Check() string      { return "flag " }

func (Outer) Inbox() <-chan Item {
	ch := make(chan Item, 1)
	ch <- Item{}
	return ch
}

func single(p Outer, ch <-chan Item) string {
	s := p.Before()
	select {
	case p := <-ch:
		s += p.Touch()
	default:
		s += p.Default()
	}
	return s + p.After()
}
func paired(p Outer, ok Flag, ch chan Item) string {
	select {
	case p, ok := <-ch:
		if ok {
			return p.Touch()
		}
	default:
		return ok.Check()
	}
	return p.After()
}
func header(p Outer) string {
	select {
	case p := <-(p.Inbox()):
		return p.Touch()
	default:
		return p.Default()
	}
}
func siblings(p Outer, left chan Item, right chan Alternate) string {
	select {
	case p := <-left:
		return p.Touch()
	case p := <-right:
		return p.Touch()
	default:
		return p.Default()
	}
}
func named(p Outer, box Holder) string {
	select {
	case p := <-box.Queue:
		return p.Touch()
	default:
		return p.Default()
	}
}
func assigned(p Outer, ch chan struct{}) string {
	select {
	case p = <-ch:
		return p.Touch()
	default:
		return p.Touch()
	}
}
func main() {
	items := make(chan Item, 4)
	items <- Item{}
	items <- Item{}
	items <- Item{}
	items <- Item{}
	empty := make(chan struct{}, 1)
	empty <- struct{}{}
	other := make(chan Alternate, 1)
	other <- Alternate{}
	println(single(Outer{}, items), paired(Outer{}, Flag{}, items), header(Outer{}))
	println(siblings(Outer{}, nil, other), named(Outer{}, Holder{items}), assigned(Outer{}, empty))
}
