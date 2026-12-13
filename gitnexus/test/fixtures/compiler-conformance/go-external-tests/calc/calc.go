package calc

type Accumulator struct {
	Total int
}

func (a *Accumulator) Add(n int) int {
	a.Total += n
	return a.Total
}

func unexportedReset(a *Accumulator) {
	a.Total = 0
}
