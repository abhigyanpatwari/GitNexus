package a_test

import pkg "example.com/extpkg/pkg"

func CallQualifiedFromExternalTest() int {
	return pkg.NewThing()
}

func CallBareFromExternalTest() int {
	return NewThing()
}
