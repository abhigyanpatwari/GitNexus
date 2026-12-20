package other
type Record struct{}
func (Record) Save() {}
type Box[T ~int] struct { Rows map[T]Record }
