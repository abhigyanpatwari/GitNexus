package indices

// The function-local declarations in main.go do not shadow names in this file.
func OtherFileType(v []User, k string) { v[k].Save() }
func OtherFileValue(v []User)          { v[true].Save() }

type Word = string
type WordChain = Word
type Flag bool
type AnotherKey string
type KeyAlias = Key
