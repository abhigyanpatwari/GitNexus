package shapes
type Item struct{}
func (Item) Store() {}
type Word = string
type Named interface{ Run() }
type Different interface{ Run() }
type Alias = Named
type Right int
func (Right) M(func(x int) Word, map[Word]int) {}
type BadFunc int
func (BadFunc) M(func(int) bool, map[string]int) {}
type BadMap int
func (BadMap) M(func(int) string, map[int]int) {}
type Needs interface{ M(func(int) string, map[string]int) }
func GoodMethod(m map[Needs]Item,k Right) { m[k].Store(); _ = m[k].Store }
func BadMethodFunc(m map[Needs]Item,k BadFunc) { m[k].Store(); _ = m[k].Store }
func BadMethodMap(m map[Needs]Item,k BadMap) { m[k].Store(); _ = m[k].Store }
func GoodMap(m map[*map[Word]int]Item,k *map[string]int) { m[k].Store(); _ = m[k].Store }
func BadMapKey(m map[*map[string]int]Item,k *map[int]int) { m[k].Store(); _ = m[k].Store }
func BadMapValue(m map[*map[string]int]Item,k *map[string]bool) { m[k].Store(); _ = m[k].Store }
func GoodFunc(m map[*func(int) string]Item,k *func(a int) (out Word)) { m[k].Store(); _ = m[k].Store }
func BadFuncResult(m map[*func(int) string]Item,k *func(int) bool) { m[k].Store(); _ = m[k].Store }
func BadFuncVariadic(m map[*func(...int)]Item,k *func([]int)) { m[k].Store(); _ = m[k].Store }
func GoodInterface(m map[*Named]Item,k *Alias) { m[k].Store(); _ = m[k].Store }
func BadNamedInterface(m map[*Named]Item,k *Different) { m[k].Store(); _ = m[k].Store }
func GoodLiteralInterface(m map[*interface{ Run(int); Extra() }]Item,k *interface{ Extra(); Run(x int) }) { m[k].Store(); _ = m[k].Store }
func BadLiteralInterface(m map[*interface{ Run(int) }]Item,k *interface{ Run(string) }) { m[k].Store(); _ = m[k].Store }
func BadInterfaceMethods(m map[*interface{ Run() }]Item,k *interface{ Stop() }) { m[k].Store(); _ = m[k].Store }
type Runner interface{ Run(int) }
func GoodEmbeddedInterface(m map[*interface{ Runner; Extra() }]Item,k *interface{ Extra(); Run(int) }) { m[k].Store(); _ = m[k].Store }
func BadEmbeddedInterface(m map[*interface{ Runner; Extra() }]Item,k *interface{ Extra(); Run(bool) }) { m[k].Store(); _ = m[k].Store }
