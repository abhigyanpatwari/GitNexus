package a

func NewThing() int {
	return 1
}

func UsesTestHelper() int {
	return onlyInInternalTest()
}
