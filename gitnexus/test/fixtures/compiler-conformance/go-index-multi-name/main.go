package example

type User struct{}
func (User) Save() {}

func AcceptedConst(v []User) { const first, key int = 0, 1; v[key].Save() }
func RejectedConst(v []User) { const first, key bool = false, true; v[key].Save() }
func AcceptedVar(v []User) { var _, key int = 0, 1; v[key].Save() }
func RejectedVar(v []User) { var _, key string = "", "x"; v[key].Save() }
