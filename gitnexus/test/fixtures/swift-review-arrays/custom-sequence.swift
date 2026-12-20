struct Item { func marker() -> String { "item" } }
struct Guest { func marker() -> String { "guest" } }
struct Array<Value>: Sequence {
    let elements: [Guest]
    func makeIterator() -> IndexingIterator<[Guest]> { elements.makeIterator() }
}
func alternate(_ xs: Array<Item>) -> String {
    for xs in xs { return xs.marker() }
    return "-"
}
print(alternate(Array<Item>(elements: [Guest()])))
print(alternate(Array<Item>(elements: [])))
