package sample

type Item struct{}
func (*Item) Touch() int { return 2 }
func (Item) Look() int { return 3 }
func wrongMap(m map[string]Item) int { return m["key"].Touch() }
func wrongMake() int { m:=make(map[string]Item); return m["key"].Touch() }
func wrongValue(m map[string]Item) func() int { return m["key"].Touch }
func wrongSliceKey() int { xs:=make([]Item,2); return xs[true].Touch() }
func wrongMapKey() int { m:=make(map[string]*Item); return m[0].Touch() }
func slice() int { xs:=make([]Item,2); return xs[1].Touch() }
func pointerMap(m map[string]*Item) int { return m["key"].Touch() }
func madePointer() int { m:=make(map[string]*Item); m["key"]=&Item{}; return m["key"].Touch() }
func valueMethod(m map[string]Item) int { return m["key"].Look() }
func copied(m map[string]Item) int { x:=m["key"];return x.Touch() }
func nested(m map[string][]Item) int { return m["key"][0].Touch() }
func methodValue(m map[string]*Item) func() int { return m["key"].Touch }
