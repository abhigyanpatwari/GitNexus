package sample
type User struct{}
func (User) Store() {}
type Users []User
func WrongString(v string) { _ = v[0].Store }
func WrongSigned(v string, n int) { _ = v[-n].Store }
func RightSigned(v Users, n int) { _ = v[-n].Store }
func WrongBound(v string) { _ = v[true].Store }
func WrongAlias(v Users){ s:=v; _=s[true].Store }
func RightAlias(v Users){ s:=v; _=s[0].Store }
func WrongSlice(v []Users){ _ = v[0][-1].Store }
func WrongAny(v []any){ _ = v[0][true].Store }
func RightSlice(v []Users){ _ = v[0][0].Store }
