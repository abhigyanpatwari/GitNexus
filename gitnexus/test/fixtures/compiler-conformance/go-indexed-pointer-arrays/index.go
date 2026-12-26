package indexdepth

type User struct{}

func (User) Save() {}

func pointer(p *[3]User) { p[2].Save() }
func commentedPointer(p * /* before */ [3] /* after */ User) { p[1].Save() }
func commentedElement(p *[3]* /* element */ User) { p[0].Save() }
func array(a [3]User) { a[1].Save() }
func nestedLength(p *[len([2]int{})]User) { p[0].Save() }
func pointerSlice(p *[ ]User) { p[0].Save() }
func pointerMap(p *map[int]User) { p[0].Save() }
func doublePointer(p **[3]User) { p[0].Save() }
