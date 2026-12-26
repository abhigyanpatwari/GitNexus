package ambiguous

import (
	both "example.org/initializers/measure"
	both "example.org/initializers/relay"
)

func Copied() int {
	x := both.Pick
	return x.Mark()
}

func Direct() int { return both.Pick.Mark() }
