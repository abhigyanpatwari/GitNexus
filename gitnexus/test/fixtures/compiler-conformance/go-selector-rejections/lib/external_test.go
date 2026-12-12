package lib_test

import "example.com/invalid/lib"

func externalField(v lib.Foreign)  { v.secret.Who() }
func externalMethod(v lib.Foreign) { v.private() }
