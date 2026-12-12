package builtin

type int = bool
type T int

func (T) M() bool { return true }

func Invalid() bool { return T(1).M() }
