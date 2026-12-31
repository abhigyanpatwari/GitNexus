package calc_test

import (
	"testing"

	"example.com/conformance/exttests/calc"
)

func TestExternalAdd(t *testing.T) {
	acc := &calc.Accumulator{Total: 1}
	_ = acc.Add(2)
}
