package rejected

import (
	pkg "example.org/constants/model"
	"example.org/constants/relay"
)

func Short() int {
	c := pkg.Bare
	return c.M()
}

func Variable() int {
	var c = pkg.Bare
	return c.M()
}

func Pointer() int { return pkg.C.P() }

type Empty struct{}

func Shadowed(pkg Empty) int { return pkg.C.M() }

func ShadowedConstant() int {
	c := relay.Taken
	return c.M()
}

func Inherited() int { c := pkg.UntypedNext; return c.M() }
func Alias() int     { c := pkg.UntypedAlias; return c.M() }
