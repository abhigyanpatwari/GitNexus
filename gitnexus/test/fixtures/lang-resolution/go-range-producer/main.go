package main

import "time"

type Actual struct{}
type Wrong struct{}
type Decoy struct{ String func() string }
type Service struct{}
type Holder struct{ Items []Actual }
type Hooks struct{ Run func() }

func (v Actual) Visit()        { println("Actual.Visit") }
func (v Wrong) Visit()         { println("Wrong.Visit") }
func (v Wrong) String() string { return "Wrong.String" }

func (s Service) Rows() map[Actual]Actual      { return map[Actual]Actual{{}: {}} }
func Rows() map[Wrong]Actual                   { return map[Wrong]Actual{{}: {}} }
func OtherRows() map[Wrong]Actual              { return Rows() }
func (s Service) OtherRows() map[Actual]Actual { return s.Rows() }

func methodRows(s Service) {
	for k := range s.Rows() {
		k.Visit()
	}
}

func otherMethodRows(s Service) {
	for k := range s.OtherRows() {
		k.Visit()
	}
}

func packageRows() {
	for k := range OtherRows() {
		k.Visit()
	}
}

func parameterRows(Rows func() map[Actual]Actual) {
	for k := range Rows() {
		k.Visit()
	}
}

func ActualRows() []Actual { return []Actual{{}} }
func aliasRows() {
	var get = ActualRows
	for _, v := range get() {
		v.Visit()
	}
}

func aliasPackageRows() {
	var get = OtherRows
	for k := range get() {
		k.Visit()
	}
}

func parens(v Actual, xs []Actual) {
	for _, v := range ((/* slice */ xs)) {
		v.Visit()
	}
}

func fieldRows(v Wrong, h Holder) {
	for _, v := range h.Items {
		v.Visit()
	}
}

func external(v Wrong) {
	for v := range time.After(0) {
		_ = v.String()
		return
	}
}

func methodValue(v Actual) { _ = v.Visit }
func callback(h Hooks)     { h.Run() }

func main() {
	s := Service{}
	methodRows(s)
	otherMethodRows(s)
	packageRows()
	parameterRows(s.Rows)
	aliasRows()
	aliasPackageRows()
	parens(Actual{}, ActualRows())
	fieldRows(Wrong{}, Holder{ActualRows()})
	external(Wrong{})
	methodValue(Actual{})
	callback(Hooks{func() { println("callback") }})
}
