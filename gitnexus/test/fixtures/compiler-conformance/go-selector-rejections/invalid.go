package invalid

import "example.com/invalid/lib"

type Left struct{ Member lib.Target }
type Right struct{ Member lib.Target }

func (Left) Echo()  {}
func (Right) Echo() {}

type Ambiguous struct {
	Left
	Right
}
type Outer struct{ lib.Foreign }

func ambiguousField(v Ambiguous)  { v.Member.Who() }
func ambiguousMethod(v Ambiguous) { v.Echo() }
func hiddenField(v Outer)         { v.secret.Who() }
func hiddenMethod(v Outer)        { v.private() }

func aliasOfType() {
	x := lib.Target
	x.Who()
}

func aliasOfFunction() {
	x := lib.Source
	x.Who()
}

func copyAmbiguous(v Ambiguous) {
	copy := v.Member
	copy.Who()
}

func copyHidden(v Outer) {
	copy := v.secret
	copy.Who()
}

func mismatchedVar(v Left) {
	var x, _ = v.Member
	x.Who()
}

func mismatchedShort(v Left) {
	x, spare := v.Member
	x.Who()
	_ = spare
}
