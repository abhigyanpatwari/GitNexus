package main

type Decoy struct{}

func (Decoy) Visit() {}

type WrongResult func(func(Decoy) int)
type OuterResult func(func(Decoy) bool) bool
type TooMany func(func(Decoy, Decoy, Decoy) bool)

func badResult(v Decoy, seq WrongResult) {
	for v := range seq {
		v.Visit()
	}
}
func outerReturns(v Decoy, seq OuterResult) {
	for v := range seq {
		v.Visit()
	}
}
func tooMany(v Decoy, seq TooMany) {
	for v := range seq {
		v.Visit()
	}
}
func shadowedBool(v Decoy) {
	type bool int
	type Seq func(func(Decoy) bool)
	var seq Seq
	for v := range seq {
		v.Visit()
	}
}
func main() {}
