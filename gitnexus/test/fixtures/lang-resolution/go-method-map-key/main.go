package witness
type Item struct{}
func (Item) Store() {}
type Required interface { M(a, b int) string }
type Embedded interface{ Required }
type IntAlias = int
type OtherInt int
type Good int
func (Good) M(x IntAlias, y int) (s string) { return "" }
type WrongArg int
func (WrongArg) M(x int, y string) string { return "" }
type WrongResult int
func (WrongResult) M(int, int) bool { return true }
type WrongCount struct{}
func (WrongCount) M(int) string { return "" }
type Variadic int
func (*Variadic) M(x int, y ...int) string { return "" }
type Distinct int
func (Distinct) M(x int, y OtherInt) string { return "" }
type HasError struct{}
func (*HasError) Error() int { return 0 }
type GoodError struct{}
func (*GoodError) Error() string { return "" }
type HasBytes int
func (HasBytes) B(rune, byte) {}
type ByteKey interface{ B(int32, uint8) }
func Accepted(m map[Required]Item, k Good) { m[k].Store(); _ = m[k].Store }
func AcceptedInline(m map[interface { M(int, int) string }]Item, k Good) { m[k].Store(); _ = m[k].Store }
func AcceptedEmbedded(m map[Embedded]Item, k Good) { m[k].Store(); _ = m[k].Store }
func AcceptedAlias(m map[ByteKey]Item, k HasBytes) { m[k].Store(); _ = m[k].Store }
func AcceptedError(m map[error]Item, k *GoodError) { m[k].Store(); _ = m[k].Store }
func BadArgument(m map[Required]Item, k WrongArg) { m[k].Store(); _ = m[k].Store }
func BadResult(m map[Required]Item, k WrongResult) { m[k].Store(); _ = m[k].Store }
func BadCount(m map[Required]Item, k WrongCount) { m[k].Store(); _ = m[k].Store }
func BadVariadic(m map[Required]Item, k *Variadic) { m[k].Store(); _ = m[k].Store }
func BadDistinct(m map[Required]Item, k Distinct) { m[k].Store(); _ = m[k].Store }
func BadEmbedded(m map[Embedded]Item, k WrongArg) { m[k].Store(); _ = m[k].Store }
func BadError(m map[error]Item, k *HasError) { m[k].Store(); _ = m[k].Store }
type OtherRequired interface{ M(string, string) string }
type Wider interface{ Required; Extra() }
type Direct struct{ Good }
func (Direct) M(string, int) string { return "" }
type Converted interface{ M(IntAlias, int) (a string) }
func AcceptedWider(m map[Required]Item, k Wider) { m[k].Store(); _ = m[k].Store }
func AcceptedEquivalent(m map[Required]Item, k Converted) { m[k].Store(); _ = m[k].Store }
func BadSourceInterface(m map[Required]Item, k OtherRequired) { m[k].Store(); _ = m[k].Store }
func BadDirectHidesPromoted(m map[Required]Item, k Direct) { m[k].Store(); _ = m[k].Store }
