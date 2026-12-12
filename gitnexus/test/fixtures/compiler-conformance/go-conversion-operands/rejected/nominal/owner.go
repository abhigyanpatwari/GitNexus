package nominal

type Count int8

func (Count) Value() int { return 1 }

func Ordinary[Other ~string](v byte) int { return Count(v).Value() }

// A type parameter with an integer constraint does not inherit the package type's methods.
func GenericOwner[Count ~int8](v byte) int { return Count(v).Value() }
