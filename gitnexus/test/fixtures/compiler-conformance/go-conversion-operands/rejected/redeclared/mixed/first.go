package mixed

func Choice(v int) int { return v }

// The first declaration is callable even when a later file redeclares its name.
func CallFunction() int { return Choice(1) }
