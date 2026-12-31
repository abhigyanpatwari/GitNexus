package expressions
type Item struct{}
func (Item) Use() {}
type Tag string
type HasM struct{}
func (HasM) M() {}
type NoM struct{}
type PtrM struct{}
func (*PtrM) M() {}
type Key int
type Spec interface{ M() }
const Word = "s"
const Ordinal = 1.0
func Flag() bool { return true }
func Index() int { return 1 }
func GoodReturn(m map[bool]Item) { m[Flag()].Use() }
func BadReturn(m []Item) { m[Flag()].Use() }
func GoodIntegerReturn(m []Item) { m[Index()].Use() }
func GoodConversion(m map[Tag]Item) { m[Tag("x")].Use() }
func BadConversion(m []Item) { m[Tag("x")].Use() }
func BadClosure(m []Item) { m[func() int {return 1}].Use() }
func GoodClosure(m map[any]Item) { m[func() int {return 1}].Use() }
func GoodLiteral(m map[HasM]Item) { m[HasM{}].Use() }
func BadLiteral(m []Item) { m[HasM{}].Use() }
func BadSigned(m map[bool]Item,k bool) { m[-k].Use() }
func BadSignedLiteral(m map[string]Item) { m[-"s"].Use() }
func BadWord(m []Item) { m[Word].Use() }
func GoodWord(m map[string]Item) { m[Word].Use() }
func BadUntyped(m map[string]Item) { m[Ordinal].Use() }
func GoodUntyped(m []Item) { m[Ordinal].Use() }
func BadSignedUntyped(m map[string]Item) { m[-Ordinal].Use() }
func BadSignedWord(m map[string]Item) { m[+Word].Use() }
func BadNegativeIndex(m []Item) { m[-Ordinal].Use() }
func BadNegativeKey(m map[uint]Item) { m[-Ordinal].Use() }
func GoodSignedKey(m map[int]Item) { m[-Ordinal].Use() }
func GoodDoubleMinus(m []Item) { m[-(-Ordinal)].Use() }
func GoodPositiveKey(m map[uint]Item) { m[+Ordinal].Use() }
func BadMissingMethod(m map[Spec]Item, k NoM) { m[k].Use() }
func GoodValue(m map[Spec]Item, k HasM) { m[k].Use() }
func BadPointerMethod(m map[Spec]Item, k PtrM) { m[k].Use() }
func GoodPointerMethod(m map[Spec]Item, k *PtrM) { m[k].Use() }
func BadGeneric[T comparable](m map[T]Item) { m[true].Use() }
func GoodGeneric[T ~bool](m map[T]Item) { m[true].Use() }
func BadTypeParam[T comparable](m []Item, k T) { m[k].Use() }
func GoodTypeParam[T ~int](m []Item, k T) { m[k].Use() }
