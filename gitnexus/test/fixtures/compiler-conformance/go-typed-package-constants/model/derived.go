package model

const (
	First, Second T = iota, iota
	Next, Last
)

const Converted = T(4)
const Alias = Last

const (
	UntypedFirst = iota
	UntypedNext
)

const UntypedAlias = UntypedNext
