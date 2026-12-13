package grouped

import (
	unit "example.org/initializers/measure"
	"example.org/initializers/relay"
)

// The compiler recovers the first declaration when resolving consumers.
const (
	Again = unit.Positive
	Again = relay.Alternate
)
