package model

type T int

func (T) M() int { return 1 }

const C T = 1
const Bare = 1

func (*T) P() int { return 7 }

type SameSpelling struct{ T int }

const Taken T = 2
