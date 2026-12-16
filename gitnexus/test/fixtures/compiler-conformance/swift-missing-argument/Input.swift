struct Item { func save(_ i: Int) -> Int { i } }
func bad(_ xs: [Item]) -> Int { xs[0].save() }
func good(_ xs: [Item]) -> Int { xs[0].save(1) }
