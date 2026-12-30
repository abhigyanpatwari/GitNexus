package use
import . "example.org/keys/foreign"
import other "example.org/keys/other"
type Key int
type Value struct{}
func (Value) Store() {}
func (Value) match() {}
type Private interface { match() }
type Public interface { Match() }
const Width = 3
func GoodValue(m map[Private]Value, k Value) { m[k].Store() }
func GoodPointer(m map[Private]Value, k *Value) { m[k].Store() }
func GoodExport(m map[Public]Value, k Foreign) { m[k].Store() }
func GoodSamePackage(m map[ForeignKey]Value, k Foreign) { m[k].Store() }
func BadUnexported(m map[Private]Value, k Foreign) { m[k].Store() }
func BadInterface(m map[Private]Value, k ForeignKey) { m[k].Store() }
func BadPrivateIdentity(m map[*interface{ match() }]Value, k *PrivateAlias) { m[k].Store() }
func GoodPrivateIdentity(m map[*interface{ match() }]Value, k *interface{ match() }) { m[k].Store() }
func GoodPublicIdentity(m map[*interface{ Match() }]Value, k *PublicAlias) { m[k].Store() }
func GoodLength(m map[int]Value, s string) { m[len(s)].Store() }
func BadLength(m map[uint8]Value, s string) { m[len(s)].Store() }
func BadCapacity(m map[Key]Value, s []int) { m[cap(s)].Store() }
func GoodBound() { const Width = Width; var m [Width]Value; m[2].Store() }
func BadBound() { const Width = Width; var m [Width]Value; m[3].Store() }
func GoodGrouped() { const (a = 2; b = a + 1); var m [b]Value; m[2].Store() }
func BadGrouped() { const (a = 2; b = a + 1); var m [b]Value; m[3].Store() }
func GoodSpec() { const (Width, b = 1, Width); var m [b]Value; m[2].Store() }
func BadSpec() { const (Width, b = 1, Width); var m [b]Value; m[3].Store() }
func GoodShadow(m map[int]Value, s string) { type int string; m[len(s)].Store() }
func GoodQualified(b other.Box[Key], k Key) { b.Rows[k].Save(); _ = b.Rows[k].Save }
func BadQualified(b other.Box[Key], k int) { b.Rows[k].Save(); _ = b.Rows[k].Save }
func GoodSpaced(b *other.Box [Key], k Key) { b.Rows[k].Save(); _ = b.Rows[k].Save }
func BadSpaced(b *other.Box [Key], k int) { b.Rows[k].Save(); _ = b.Rows[k].Save }
