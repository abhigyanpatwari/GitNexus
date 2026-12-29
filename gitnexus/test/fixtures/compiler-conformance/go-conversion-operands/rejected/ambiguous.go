package rejected

import (
	"example.org/operands/empty"
	"example.org/operands/other"
)

func Ambiguous() int { return other.Other(1).Value() }
func Answer() int    { return other.Answer() }
