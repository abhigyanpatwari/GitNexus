package model

func LocalConversion() T { return T(2) }

func LocalConvertedCall() int { return T(2).M() }

// A function-local type has no methods. Its declaration starts at the type name.
func BeforeShadow() int {
	value := T(3).M()
	type T int
	_ = T(4)
	return value
}
