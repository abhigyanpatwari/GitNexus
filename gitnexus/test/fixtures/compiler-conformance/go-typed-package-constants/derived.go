package constants

import (
	pkg "example.org/constants/model"
	"example.org/constants/relay"
)

func Grouped() int        { c := pkg.Second; return c.M() }
func Inherited() int      { var c = pkg.Last; return c.M() }
func FromConversion() int { c := pkg.Converted; return c.M() }
func FromAlias() int      { return pkg.Alias.M() }
func Republished() int    { c := relay.Published; return c.M() }
