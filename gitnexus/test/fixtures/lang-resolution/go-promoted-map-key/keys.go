package promotion
type Item struct{}
func (Item) Store() {}
type Need interface { M() int }
type Left int
func (Left) M() int { return 1 }
type Right int
func (Right) M() int { return 2 }
type TextKey int
func (TextKey) M() string { return "" }
type Ptr int
func (*Ptr) M() int { return 3 }
type Fields struct { Left; M int }
type Pair struct { Left; Right }
type Outer struct { Left }
type Deeper struct { Outer; Right }
type PValue struct { Ptr }
type Child struct { Left }
func (*Child) M() string { return "" }
type C1 struct { Left }
type C2 struct { Left }
type Diamond struct { C1; C2 }
type Alias = Left
type Recursive struct { *Recursive; Right }
type Distinct Left
func (Distinct) M() int { return 4 }
func GoodAnonymous(m map[Need]Item, k struct{Left}) { m[k].Store(); _ = m[k].Store }
func GoodInterface(m map[Need]Item, k struct{Need}) { m[k].Store(); _ = m[k].Store }
func GoodPtrEmbed(m map[Need]Item, k struct{*Ptr}) { m[k].Store(); _ = m[k].Store }
func GoodPtrOuter(m map[Need]Item, k *PValue) { m[k].Store(); _ = m[k].Store }
func GoodShallow(m map[Need]Item, k Deeper) { m[k].Store(); _ = m[k].Store }
func GoodAlias(m map[Need]Item, k struct{Alias}) { m[k].Store(); _ = m[k].Store }
func GoodCycle(m map[Need]Item, k *Recursive) { m[k].Store(); _ = m[k].Store }
func GoodDirect(m map[Need]Item, k Distinct) { m[k].Store(); _ = m[k].Store }
func GoodEmptyInterface(m map[any]Item, k struct{M int}) { m[k].Store(); _ = m[k].Store }
func BadEmpty(m map[Need]Item, k struct{}) { m[k].Store(); _ = m[k].Store }
func BadPlain(m map[Need]Item, k *struct{ X int }) { m[k].Store(); _ = m[k].Store }
func BadField(m map[Need]Item, k struct{ M int }) { m[k].Store(); _ = m[k].Store }
func BadHidden(m map[Need]Item, k struct{Left; M int}) { m[k].Store(); _ = m[k].Store }
func BadNamedHidden(m map[Need]Item, k *Fields) { m[k].Store(); _ = m[k].Store }
func BadAmbiguous(m map[Need]Item, k Pair) { m[k].Store(); _ = m[k].Store }
func BadDiamond(m map[Need]Item, k *Diamond) { m[k].Store(); _ = m[k].Store }
func BadSignature(m map[Need]Item, k struct{TextKey}) { m[k].Store(); _ = m[k].Store }
func BadPointer(m map[Need]Item, k PValue) { m[k].Store(); _ = m[k].Store }
func BadPointerHides(m map[Need]Item, k Child) { m[k].Store(); _ = m[k].Store }
