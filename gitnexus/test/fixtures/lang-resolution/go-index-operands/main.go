package indices

type User struct{}
type Offset int
type Key string

func (User) Save() {}

func SingleBool(v []User)                             { v[true].Save() }
func NestedBool(v [][]User)                           { v[true][0].Save() }
func NestedString(v [][]User, k string)               { v[0][k].Save() }
func ArrayString(v [5]User)                           { v["bad"].Save() }
func SliceNil(v []User)                               { v[nil].Save() }
func SliceFloat(v []User)                             { v[1.25].Save() }
func SliceTypedFloat(v []User, k float64)             { v[k].Save() }
func SliceVariable(v []User)                          { var k string; v[k].Save() }
func ArrayBoolean(v [8]User, k bool)                  { v[k].Save() }
func MapBool(v map[bool]User)                         { v[true].Save() }
func MapString(v map[string]User)                     { v["abc"].Save() }
func MapWrongLiteral(v map[string]User)               { v[2].Save() }
func MapWrongKey(v map[int]User, k string)            { v[k].Save() }
func MapWrongTypeWidth(v map[int8]User, k int)        { v[k].Save() }
func MapWrongFloat(v map[int]User)                    { v[0.5].Save() }
func MapIntFloat(v map[int]User)                      { v[1.0].Save() }
func MapFloat(v map[float64]User)                     { v[0.5].Save() }
func MapByteOverflow(v map[byte]User)                 { v[256].Save() }
func MapNegativeKey(v map[int]User)                   { v[-1].Save() }
func SliceUint64(v []User, k uint64)                  { v[k].Save() }
func SliceFloatInteger(v []User)                      { v[1.00].Save() }
func SlicePureZeroImaginary(v []User)                 { v[0i].Save() }
func SliceRune(v []User)                              { v['a'].Save() }
func SliceNamedType(v []User, k Offset)               { v[k].Save() }
func MapNamedType(v map[Key]User, k Key)              { v[k].Save() }
func MapEmptyInterface(v map[interface{}]User, k int) { v[k].Save() }
func MapAnyNil(v map[any]User)                        { v[nil].Save() }
func MapPointerNil(v map[*int]User)                   { v[nil].Save() }
func SliceShadowTrue(v []User, true int)              { v[true].Save() }
func SliceShadowNil(v []User, nil int)                { v[nil].Save() }
func SliceShadowType(v []User)                        { type string = int; var k string; v[k].Save() }
func MapShadowKey(v []User)                           { type string = int; var m map[string]User; m[1].Save() }
func MixedNested(v []map[string]User)                 { v[1]["x"].Save() }
func MixedNestedBad(v []map[string]User)              { v[1][2].Save() }
func MixedNestedBadSlice(v []map[string]User)         { v["1"]["x"].Save() }
func MapSlices(v map[string][]User)                   { v["x"][0].Save() }
func MapSlicesBad(v map[string][]User)                { v["x"]["bad"].Save() }
func ArrayRune(v [3]User)                             { v['\x01'].Save() }
func ArrayWide(v [3]User, i int64)                    { v[i].Save() }
func MapByteRune(v map[byte]User, k uint8)            { v[k].Save() }
func SliceLocalLiteral(v []User)                      { var k string = "bad"; v[k].Save() }
func MapArrayKey(v map[[2]int]User, k [2]int)         { v[k].Save() }
func SliceShadowRange(v []User) {
	for true := range v {
		v[true].Save()
	}
}
func SliceShadowShort(v []User)                            { true := 0; v[true].Save() }
func SliceShadowParameter[string ~int](v []User, k string) { v[k].Save() }

func TypedConstant(v []User)           { const i float64 = 1; v[i].Save() }
func UntypedConstant(v []User)         { const i = 1.0; v[i].Save() }
func MapTypedConstant(v map[int8]User) { const i int = 1; v[i].Save() }

func ArrayPastEnd(v [4]User)           { v[4].Save() }
func SliceNegative(v []User)           { v[-1].Save() }
func SliceOverflow(v []User)           { v[18446744073709551616].Save() }
func SliceImaginary(v []User)          { v[2i].Save() }
func SliceHexFloat(v []User)           { v[0x4p-2].Save() }
func MapComplex(v map[complex128]User) { v[2i].Save() }
func MapOverflow(v map[uint8]User)     { v[-1].Save() }
func SliceAggregate(v []User, k *int)  { v[k].Save() }

func MapArrayBoolean(v map[[2]int]User)        { v[true].Save() }
func MapPointerInteger(v map[*int]User, k int) { v[k].Save() }
func MapNilArray(v map[[1]int]User)            { v[nil].Save() }

func MapFloat32Overflow(v map[float32]User)      { v[1e50].Save() }
func MapFloat64Wide(v map[float64]User)          { v[1e50].Save() }
func MapFloat64Overflow(v map[float64]User)      { v[1e400].Save() }
func MapComplex64Overflow(v map[complex64]User)  { v[1e50i].Save() }
func MapComplex128Wide(v map[complex128]User)    { v[1e50i].Save() }
func MapFloat32Round(v map[float32]User)         { v[340282356779733661637539395458142568447].Save() }
func MapFloat32RoundOverflow(v map[float32]User) { v[340282356779733661637539395458142568448].Save() }

func SliceWordAlias(v []User, k WordChain)             { v[k].Save() }
func SliceDistinctBool(v []User, k Flag)               { v[k].Save() }
func MapAliasBuiltin(v map[Word]User, k string)        { v[k].Save() }
func MapAliasKey(v map[Key]User, k KeyAlias)           { v[k].Save() }
func MapDistinctLiteral(v map[Key]User)                { v["x"].Save() }
func MapDistinctBool(v map[Flag]User)                  { v[true].Save() }
func MapDistinctBuiltin(v map[Key]User, k string)      { v[k].Save() }
func MapDifferentDefined(v map[Key]User, k AnotherKey) { v[k].Save() }
func MapDistinctInteger(v map[Offset]User, k int)      { v[k].Save() }
func SliceAliasDeclarationLocal(v []User, k Word)      { type string = int; v[k].Save() }
func SliceTypeParameter[Word ~int](v []User, k Word)   { v[k].Save() }
func SliceLateType(v []User)                           { var k Offset; type Offset = string; v[k].Save() }
func SliceDeclaredBeforeBody(v []User, k Offset)       { type Offset string; v[k].Save() }
func MapLocalType(v []User)                            { type Key = int; var m map[Key]User; m[0].Save() }
func SliceAliasLocal(v []User)                         { var k Word; v[k].Save() }

type GenericAlias[string any] = []string
type Box[T ~int] struct{}

func (*Box[string]) ReceiverShadow(v []User, k string) { v[k].Save() }
func AfterGenericAlias(v []User, k string)             { v[k].Save() }
func readWord() Word                                   { return "x" }
func readOffset() Offset                               { return 0 }
func SliceAssignedWord(v []User)                       { var k Word = readWord(); v[k].Save() }
func SliceAssignedOffset(v []User)                     { var k Offset = readOffset(); v[k].Save() }
func SliceUnknownCall(v []User, f func() int)          { k := f(); v[k].Save() }

func BeforeValueShadow(v []User)                       { v[true].Save(); true := 0; _ = true }
func AfterValueShadow(v []User)                        { true := 0; v[true].Save() }
func ShadowedBoolean(v []User, true bool)              { v[true].Save() }
func ShadowedStringKey(v map[string]User, true string) { v[true].Save() }

type MethodKey bool

func (MethodKey) M() {}

type MethodKeyInterface interface{ M() }
type MethodKeyAlias = MethodKeyInterface
type EmptyKeyInterface interface{}

type NestedMethods interface { EmptyKeyInterface; M() }
type RequiredKey interface { NestedMethods }
type OptionalKey interface { EmptyKeyInterface }
func BadLaterMethod(m map[NestedMethods]User, k bool) { m[k].Save() }
func BadEmbeddedMethod(m map[RequiredKey]User) { m[true].Save() }
func GoodEmbeddedMethod(m map[RequiredKey]User, k MethodKey) { m[k].Save() }
func GoodEmbeddedEmpty(m map[OptionalKey]User, k bool) { m[k].Save() }

func MapInterfaceBadLiteral(m map[interface{ M() }]User)           { m[true].Save() }
func MapInterfaceBadTyped(m map[interface{ M() }]User, k bool)     { m[k].Save() }
func MapInterfaceDefined(m map[interface{ M() }]User, k MethodKey) { m[k].Save() }
func MapInterfaceEmptyBool(m map[interface{}]User, k bool)         { m[k].Save() }
func MapInterfaceNil(m map[interface{ M() }]User)                  { m[nil].Save() }
func MapNamedMethodBad(m map[MethodKeyInterface]User, k bool)      { m[k].Save() }
func MapNamedMethodKey(m map[MethodKeyAlias]User, k MethodKey)     { m[k].Save() }
func MapNamedEmpty(m map[EmptyKeyInterface]User, k bool)           { m[k].Save() }

type Pair struct{ X int }
type Values []int

func BadNamedStruct(users []User, k Pair)                         { users[k].Save() }
func BadNamedSlice(users [][]User, k Values)                      { users[0][k].Save() }
func BadNamedInterface(users []User, k MethodKeyInterface)        { users[k].Save() }
func BadStructKey(users map[Pair]User, k string)                  { users[k].Save() }
func BadStructLiteral(users map[Pair]User)                        { users[true].Save() }
func BadArrayKey(users map[[2]int]User, k [3]int)                 { users[k].Save() }
func GoodStructKey(users map[Pair]User, k Pair)                   { users[k].Save() }
func GoodArrayKey(users map[[2]int]User, k [2]int)                { users[k].Save() }
func GoodChannel(users map[chan<- int]User, k chan int)           { users[k].Save() }
func BadArrayElement(users map[[2]string]User, k [2]int)          { users[k].Save() }
func BadChannelDirection(users map[chan<- int]User, k <-chan int) { users[k].Save() }
func GoodReceiveChannel(users map[<-chan int]User, k chan int)    { users[k].Save() }
func SliceExpression(v []User, i int)                             { v[i+1].Save() }

type Item struct{ Mark int }
func (Item) Store() {}
type ValueKey int
func (ValueKey) M() {}
type PtrKey int
func (*PtrKey) M() {}
type Embedded struct{ ValueKey }
type Required interface{ M() }
type Empty interface{}
type IntPointer = *int
type TagKey = struct{ X int `json:"]"` }
const Width = 1 + 1
const (
    firstWidth, firstHeight = 2, 3
    copiedWidth, copiedHeight
)
type Vec[VecKey any] []VecKey
type Dict[MapKey comparable] map[MapKey]Item
type Fixed[ArrayKey any] [2]ArrayKey
type Ptr[PointerKey any] *PointerKey
type Pipe[ChannelKey any] chan ChannelKey
type Fn[FunctionKey any] func(FunctionKey)
type Alias[AliasKey any] = []AliasKey

func GoodMethod(m map[Required]Item, k ValueKey) { m[k].Store(); _ = m[k].Store }
func GoodPointer(m map[Required]Item, k *PtrKey) { m[k].Store(); _ = m[k].Store }
func GoodPromoted(m map[Required]Item, k Embedded) { m[k].Store(); _ = m[k].Store }
func GoodEmbeddedPointer(m map[Required]Item, k *struct{ ValueKey }) { m[k].Store(); _ = m[k].Store }
func GoodNil(m map[Required]Item) { m[nil].Store(); _ = m[nil].Store }
func GoodEmpty(m map[Empty]Item, k *int) { m[k].Store(); _ = m[k].Store }
func BadPointer(m map[interface{ M() }]Item, k *int) { m[k].Store(); _ = m[k].Store }
func BadAlias(m map[Required]Item, k IntPointer) { m[k].Store(); _ = m[k].Store }
func BadDoublePointer(m map[Required]Item, k **PtrKey) { m[k].Store(); _ = m[k].Store }
func BadPointerToInterface(m map[Required]Item, k *Required) { m[k].Store(); _ = m[k].Store }
func BadChannel(m map[Required]Item, k chan int) { m[k].Store(); _ = m[k].Store }
func BadArray(m map[Required]Item, k [2]int) { m[k].Store(); _ = m[k].Store }
func BadFunction(m map[Required]Item, k func()) { m[k].Store(); _ = m[k].Store }
func BadEmpty(m map[Required]Item, k any) { m[k].Store(); _ = m[k].Store }
func GoodArithmetic(m map[[1+1]int]Item, k [2]int) { m[k].Store(); _ = m[k].Store }
func GoodNamedBound(m map[[Width]int]Item, k [0x2]int) { m[k].Store(); _ = m[k].Store }
func BadArithmetic(m map[[1+1]int]Item, k [3]int) { m[k].Store(); _ = m[k].Store }
func BadNamedBound(m map[[Width]int]Item, k [3]int) { m[k].Store(); _ = m[k].Store }
func BadConstantIndex(m [Width]Item) { m[2].Store(); _ = m[2].Store }
func GoodShadowedBound(m map[[Width]int]Item) { const Width = 2; var k [Width]int; m[k].Store(); _ = m[k].Store }
func BadShadowedBound(m map[[Width]int]Item) { const Width = 3; var k [Width]int; m[k].Store(); _ = m[k].Store }
func GoodRepeatedBound(m map[[copiedWidth]int]Item, k [2]int) { m[k].Store(); _ = m[k].Store }
func BadRepeatedBound(m map[[copiedHeight]int]Item, k [2]int) { m[k].Store(); _ = m[k].Store }
func GoodSpacedMap(m map [string]Item) { m["x"].Store(); _ = m["x"].Store }
func BadSpacedMap(m map [string]Item) { m[1].Store(); _ = m[1].Store }
func GoodTag(m map[struct{ X int `json:"]"` }]Item, k TagKey) { m[k].Store(); _ = m[k].Store }
func GoodQuotedTag(m map[struct{ X int "json:\"[\"" }]Item, k struct{ X int "json:\"[\"" }) { m[k].Store(); _ = m[k].Store }
func GoodRuneBound(m map[['['-'Z']int]Item, k [1]int) { m[k].Store(); _ = m[k].Store }
func GoodComment(m map[struct{ X /* ] */ int }]Item, k struct{ X int }) { m[k].Store(); _ = m[k].Store }
func BadAnyInt(m map[any]Item) { m[0x10000000000000000].Store(); _ = m[0x10000000000000000].Store }
func GoodAnyFloat(m map[any]Item) { m[18446744073709551616.0].Store(); _ = m[18446744073709551616.0].Store }
func BadQuotedArray(m map[[']'-'[' ]int]Item, k [3]int) { m[k].Store(); _ = m[k].Store }
func GoodRuneLength(m [']'-'[' ]Item) { m[1].Store(); _ = m[1].Store }
func BadRuneLength(m [']'-'[' ]Item) { m[2].Store(); _ = m[2].Store }
func BadTagDelimiter(m map[struct{ X int `json:"]"` }]Item, k struct{ X int `json:"["` }) { m[k].Store(); _ = m[k].Store }
