package rangebindings

type (
	Path   []byte
	Lookup map[Key]Item
	Pair   [2]Item
)

func (Path) Length() int { return 0 }
func (Lookup) Fetch()    {}
func (Pair) Left()       {}
func (Entries) Scan()    {}

func UseOwners(p Path, m Lookup, a Pair, f Entries, ch Stream) {
	p.Length()
	m.Fetch()
	a.Left()
	f.Scan()
	ch.Mark()
}
