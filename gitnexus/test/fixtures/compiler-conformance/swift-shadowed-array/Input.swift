struct Item { func save() -> Int { 1 } }
struct Entry { func save() -> Int { 2 } }
struct Array<Element> {
    subscript(i: Int) -> Entry { Entry() }
}
func local(_ xs: Array<Item>) -> Int { xs[0].save() }
func system(_ xs: Swift.Array<Item>) -> Int { xs[0].save() }
func literal(_ xs: [Item]) -> Int { xs[0].save() }
