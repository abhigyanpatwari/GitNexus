package shadow
type Local struct{}
func (Local) Write() {}
func len(s string) bool { return s != "" }
func GoodRedeclared(m map[bool]Local, s string) { m[len(s)].Write() }
func BadRedeclared(m map[int]Local, s string) { m[len(s)].Write() }
