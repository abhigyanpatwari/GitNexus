struct Item { func save() -> Int { 1 } }
func bad(_ xs: [Item]) -> Int { xs["abc"].save() }
