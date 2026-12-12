package keys

type Item struct{}
func (Item) Store() {}
type Key int
type Box[T ~int] struct { Rows map[T]Item }

func GoodCompact(b Box[Key], k Key) { b.Rows[k].Store(); _ = b.Rows[k].Store }
func GoodSpaced(b Box [Key], k Key) { b.Rows[k].Store(); _ = b.Rows[k].Store }
func GoodPointer(b * Box [Key], k Key) { b.Rows[k].Store(); _ = b.Rows[k].Store }
func BadCompact(b Box[Key], k int) { b.Rows[k].Store(); _ = b.Rows[k].Store }
func BadSpaced(b Box [Key], k int) { b.Rows[k].Store(); _ = b.Rows[k].Store }
func BadPointer(b * Box [Key], k int) { b.Rows[k].Store(); _ = b.Rows[k].Store }
