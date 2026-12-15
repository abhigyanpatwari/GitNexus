package example

type User struct{ Callback func() }
func (User) Save() {}

func Call(v []User) { v[0].Save() }
func BadCall(v []User) { v[true].Save() }
func NestedCall(v [][]User) { v[0][0].Save() }
func BadFirstCall(v [][]User) { v[true][0].Save() }
func BadLastCall(v [][]User, k string) { v[0][k].Save() }
func Read(v []User) func() { return v[0].Save }
func BadRead(v []User) func() { return v[true].Save }
func NestedRead(v [][]User) func() { return v[0][0].Save }
func BadFirstRead(v [][]User) func() { return v[true][0].Save }
func BadLastRead(v [][]User, k string) func() { return v[0][k].Save }
func ReadExpression(v []User, n int) func() { return v[n+1].Save }
func PlainRead(v User) func() { return v.Save }
func ReadCallback(v []User) func() { return v[0].Callback }
func CallCallback(v []User) { v[0].Callback() }
func BadCallback(v []User) func() { return v[true].Callback }
