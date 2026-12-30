package main

import "fmt"

type Value interface{ ID() int }
type A int
type B int
type C int
type D int
func (v A) ID() int { return int(v) }
func (v B) ID() int { return int(v) }
func (v C) ID() int { return int(v) }
func (v D) ID() int { return int(v) }

func id(v Value) int { if v == nil { return -1 }; return v.ID() }

func probe(x Value) (string, int, int, int) {
    outer := &x
    var read func() Value
    var arm string
    switch x := x.(type) {
    case A:
        arm = "single"
        read = func() Value { return x }
        x = A(101)
    case B, C:
        arm = "multi"
        if &x == outer { panic("multi reused outer storage") }
        read = func() Value { return x }
        x = D(102)
    case nil:
        arm = "nil"
        if &x == outer { panic("nil reused outer storage") }
        read = func() Value { return x }
        x = B(103)
    default:
        arm = "default"
        if &x == outer { panic("default reused outer storage") }
        read = func() Value { return x }
        x = A(104)
    }
    before := id(x)
    x = D(999)
    return arm, before, id(read()), id(*outer)
}

func main() {
    for i, v := range []Value{A(1), B(2), nil, D(4)} {
        arm, outerBefore, captured, outerAfter := probe(v)
        if outerBefore != id(v) || captured != 101+i || outerAfter != 999 { panic(arm) }
        fmt.Println(arm, outerBefore, captured, outerAfter)
    }
}
