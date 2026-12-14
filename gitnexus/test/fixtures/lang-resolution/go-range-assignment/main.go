package main

type Action interface{ Visit() string }
type Alternate struct{}
type Item struct{}

func (Alternate) Visit() string { return "alternate" }
func (Item) Visit() string      { return "item" }
func (Item) OnlyItem() string   { return "only item" }
func rows(nonempty bool) []Item {
	if nonempty {
		return []Item{{}}
	}
	return nil
}

func named(x Action, nonempty bool) {
	println("entry", x.Visit())
	for _, x = range rows(nonempty) {
		println("body", x.Visit())
	}
	println("exit", x.Visit())
}

func anonymous(x interface{ Visit() string }, values []Item) {
	for _, x = range values {
		println("anonymous", x.Visit())
	}
}

func mutable(x Action, values []Item, swap bool) {
	for _, x = range values {
		println("initial", x.Visit())
		if swap {
			x = Alternate{}
		}
		println("after possible write", x.Visit())
	}
	println("mutable exit", x.Visit())
}

func alwaysReassigned(x Action, values []Item) {
	for _, x = range values {
		x = Alternate{}
		println("after definite write", x.Visit())
	}
}

func throughInterface(x Action, values []Action) {
	for _, x = range values {
		println("interface element", x.Visit())
	}
}

func concrete(x Item, values []Item) {
	for _, x = range values {
		println("concrete", x.Visit())
	}
}

func main() {
	named(Alternate{}, false)
	named(Alternate{}, true)
	anonymous(Alternate{}, []Item{{}})
	mutable(Alternate{}, []Item{{}}, false)
	mutable(Alternate{}, []Item{{}}, true)
	alwaysReassigned(Alternate{}, []Item{{}})
	throughInterface(Alternate{}, []Action{Item{}, Alternate{}})
	concrete(Item{}, []Item{{}})
}
