package relay

import unit "example.org/initializers/measure"

const Imported = unit.Alias
const Explicit unit.Level = -2

// This untyped declaration shares the name of the imported typed constant.
const Colliding = 1

func Level(x int) int { return x }

const Pick = unit.Positive

type Alternative int8

func (Alternative) Mark() int { return 7 }

const Alternate Alternative = 2
