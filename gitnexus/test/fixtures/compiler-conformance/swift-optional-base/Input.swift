struct Item { func save() -> Int { 1 } }
func bad(_ xs: [Item]?) -> Int { xs[0].save() }
func good(_ xs: [Item]?) -> Int? { xs?[0].save() }
