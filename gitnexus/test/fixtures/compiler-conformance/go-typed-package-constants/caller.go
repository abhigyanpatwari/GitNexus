package constants

import (
	pkg "example.org/constants/model"
	"example.org/constants/relay"
)

func Short() int {
	c := pkg.C
	return c.M()
}

func Variable() int {
	var c = pkg.C
	return c.M()
}

var saved = pkg.C

func PackageVariable() int { return saved.M() }

type Holder struct{ Field pkg.T }

func Field() int {
	h := Holder{Field: pkg.C}
	return h.Field.M()
}

func Direct() int { return pkg.C.M() }

func Addressable() int {
	c := pkg.C
	return c.P()
}

func Conversion() pkg.T { return pkg.T(1) }

func ConvertedCall() int { return pkg.T(1).M() }

type Local struct{}

func (Local) M() int { return 9 }

type Shadow struct{ C Local }

func Shadowed(pkg Shadow) int { return pkg.C.M() }

func ForeignType() int {
	var c = relay.Imported
	return c.M()
}

func ForeignDirect() int { return relay.Imported.M() }
