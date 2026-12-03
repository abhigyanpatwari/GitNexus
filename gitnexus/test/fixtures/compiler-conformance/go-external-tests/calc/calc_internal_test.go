package calc

import "testing"

func TestInternalReset(t *testing.T) {
	acc := &Accumulator{}
	_ = acc.Add(5)
	unexportedReset(acc)
}
