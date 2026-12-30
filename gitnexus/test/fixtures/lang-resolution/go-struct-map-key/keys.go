package witness
type Item struct{}
func (Item) Store() {}
type Word = string
type Identifier string
type Local struct{ Name Word `json:"]"` }
type Embedded struct{}
type Named struct{ Embedded }
func GoodNamed(m map[struct { Name string `json:"]"` }]Item, k Local) { m[k].Store(); _ = m[k].Store }
func GoodInterpreted(m map[struct{ Name string `json:"]"` }]Item, k struct{ Name string "json:\"]\"" }) { m[k].Store(); _ = m[k].Store }
func GoodEmbedded(m map[struct{ Embedded }]Item, k Named) { m[k].Store(); _ = m[k].Store }
func GoodGroups(m map[struct{ A, B string }]Item, k struct{ A Word; B string }) { m[k].Store(); _ = m[k].Store }
func BadTag(m map[struct{ Name string `json:"other"` }]Item, k Local) { m[k].Store(); _ = m[k].Store }
func BadName(m map[struct{ Alias string `json:"]"` }]Item, k Local) { m[k].Store(); _ = m[k].Store }
func BadOrder(m map[struct{ A int; B bool }]Item, k struct{ B bool; A int }) { m[k].Store(); _ = m[k].Store }
func BadDefined(m map[struct{ Name Identifier }]Item, k struct{ Name string }) { m[k].Store(); _ = m[k].Store }
func BadEmbedding(m map[struct{ Embedded Embedded }]Item, k Named) { m[k].Store(); _ = m[k].Store }
func GoodUnicode(m map[struct{ K int `α` }]Item, k struct{ K int "\u03b1" }) { m[k].Store(); _ = m[k].Store }
func GoodByteTag(m map[struct{ K int "\x41" }]Item, k struct{ K int "\101" }) { m[k].Store(); _ = m[k].Store }
func GoodEmptyTag(m map[struct{ K int }]Item, k struct{ K int "" }) { m[k].Store(); _ = m[k].Store }
func BadEncodedBytes(m map[struct{ K int `ÿ` }]Item, k struct{ K int "\xff" }) { m[k].Store(); _ = m[k].Store }
func WrongReceiver(k struct{ X int `json:".Item["` }) { k.Store() }
