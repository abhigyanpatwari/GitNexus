func array(_ items: Array<Item>) -> Int { items[0].save() }
func shorthand(_ items: [Item]) -> Int { items[0].save() }
func custom(_ items: Box) -> Int { items[0].save() }
func optional(_ items: [Other]?) -> Int? { items?[0].save() }
