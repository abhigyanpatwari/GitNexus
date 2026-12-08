struct Item {
    func marker() -> String { "item" }
    func innerMarker() -> String { "inner" }
}
struct Guest {
    func marker() -> String { "guest" }
    func innerMarker() -> String { "guest inner" }
}
func localTypes(_ items: [Item]) -> String {
    struct Inner { let items: Guest }
    enum Choice { case items(Guest) }
    actor Worker { let items = Guest() }
    return items[0].marker()
}
func closureScopes(_ items: [Item]) -> [String] {
    let pick = { (items: Guest) in items.marker() }
    return [pick(Guest()), items[0].marker()]
}
print(localTypes([Item()]), closureScopes([Item()]).joined(separator: ","))
func mapAndOuter(_ items: [Item]) -> String {
    let labels = items.map { items in items.innerMarker() }
    let outer = items[0].marker()
    return labels[0] + outer
}
print(mapAndOuter([Item()]))
