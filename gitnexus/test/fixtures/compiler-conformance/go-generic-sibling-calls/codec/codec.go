package codec

type Format struct{ Name string }

// Default calls a generic function of a sibling file in its own package.
func Default() Format { return Decode[Format]("") }

// Convert has the name of a function in package main, which must not be linked here.
var Convert = []func(string) Format{Decode[Format]}

func First(data string) Format { return Convert[0](data) }
