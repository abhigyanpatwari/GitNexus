package a

func onlyInInternalTest() int {
	return 2
}

func CallBareFromInternalTest() int {
	return NewThing()
}
