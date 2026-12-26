package rejected

import (
	"example.org/operands/alias"
	"example.org/operands/numeric"
)

func BooleanAlias() int { return alias.Count(1).Value() }
func Private() int      { return numeric.hidden(2).Secret() }
