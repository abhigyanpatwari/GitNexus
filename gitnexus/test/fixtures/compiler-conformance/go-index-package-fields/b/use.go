package b
import . "example.org/keys/a"
import "io"
type Item struct{}
func (Item) Save(){}
type Local struct { x int }
type ReadKey interface { io.Reader }
func ForeignPrivate(m map[struct{x int}]Item, key Hidden) { m[key].Save() }
func LocalPrivate(m map[struct{x int}]Item, key Local) { m[key].Save() }
func ForeignPublic(m map[struct{X int}]Item, key Public) { m[key].Save() }
func MissingReader(m map[ReadKey]Item) { m[7].Save() }
func NilReader(m map[ReadKey]Item) { m[nil].Save() }
