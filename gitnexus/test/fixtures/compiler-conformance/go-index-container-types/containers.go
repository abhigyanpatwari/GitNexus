package containers
type Entry struct{}
func (Entry) Load() {}
type Entries []Entry
type Slots map[bool]Entry
type Embeds struct{ Entries }
const Width = 2
func Source[T comparable](v []Entry) []Entry { return v }
func Many[T any](head T, tail ...T) []Entry { return nil }
func Zero[T any](xs ...T) []Entry { return nil }
func GoodVariadic() { Many[int](1,2,3)[0].Load(); _ = Many[int](1,2,3)[0].Load }
func GoodZeroVariadic() { Zero[int]()[0].Load(); _ = Zero[int]()[0].Load }
func GoodSpread(xs []int) { Many[int](1,xs...)[0].Load(); _ = Many[int](1,xs...)[0].Load }
func BadMissing() { Many[int]()[0].Load(); _ = Many[int]()[0].Load }
func BadSpread(xs []int) { Many[int](1,2,xs...)[0].Load(); _ = Many[int](1,2,xs...)[0].Load }
func GoodNamed(v Entries) {v[0].Load(); _ = v[0].Load}
func BadNamed(v Entries) {v[true].Load(); _ = v[true].Load}
func GoodNamedMap(v Slots) {v[true].Load(); _ = v[true].Load}
func BadNamedMap(v Slots) {v[0].Load(); _ = v[0].Load}
func GoodArrayPointer(v *[2]Entry) {v[0].Load(); _ = v[0].Load}
func BadArrayPointer(v *[2]Entry) {v[2].Load(); _ = v[2].Load}
func BadEmbedded(v Embeds) {v[0].Load(); _ = v[0].Load}
func BadAny(v any) {v[0].Load(); _ = v[0].Load}
func BadPointer(v *Entry) {v[0].Load(); _ = v[0].Load}
func BadString(v string) {v[true].Load(); _ = v[true].Load}
func GoodReturn(v []Entry) {Source[int](v)[0].Load(); _ = Source[int](v)[0].Load}
func BadReturn(v []Entry) {Source[int](v)[true].Load(); _ = Source[int](v)[true].Load}
func GoodConstant(v []Entry) {v[Width-1].Load(); _ = v[Width-1].Load}
func BadConstant(v map[bool]Entry) {v[Width-1].Load(); _ = v[Width-1].Load}
type Holder[T comparable] struct{ Values map[T]Entry }
func GoodField[T comparable](h Holder[T], k T) { h.Values[k].Load(); _ = h.Values[k].Load }
func GoodConcreteField(h Holder[bool]) { h.Values[true].Load(); _ = h.Values[true].Load }
type Pair[T comparable] struct{ Value T }
func BadNestedField(h Holder[Pair[int]]) { h.Values[true].Load(); _ = h.Values[true].Load }
func BadConcreteField(h Holder[bool]) { h.Values["x"].Load(); _ = h.Values["x"].Load }
