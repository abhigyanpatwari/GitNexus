package rejected

import pkg "example.org/constants/model"

func WrongKind() int   { return pkg.T("x").M() }
func Overflow() int    { return pkg.T(1e40).M() }
func MissingArg() int  { return pkg.T().M() }
func MoreArgs() int    { return pkg.T(1, 2).M() }
func LocalShadow() int { type T int; return T(1).M() }
func BadPointer() int  { return pkg.T(1).P() }

func MissingReceiver() int { return pkg.T.M() }
func WrongReceiver() int   { return pkg.T.M("no") }

type T int

func (T) M() int { return 1 }

func NestedType() int {
	n := T(1).M()
	{
		n += T(1).M()
		type T int
		n += T(1).M()
	}
	return n + T(1).M()
}

func Anonymous(pkg struct{ C int }) int { return pkg.C.M() }

func LocalAlias() int {
	type T = bool
	return T(1).M()
}
