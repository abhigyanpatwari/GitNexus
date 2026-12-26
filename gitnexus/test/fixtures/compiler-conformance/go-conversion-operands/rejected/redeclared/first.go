package redeclared

type Status int8

// The compiler recovers the first type and classifies Status(1) as a conversion.
func Bare() any { return Status(1) }
