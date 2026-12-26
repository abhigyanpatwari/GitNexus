struct Item {
    func ready() -> Bool { true }
    func append(_ value: Item) { print("wrong") }
    func marker() -> String { "item" }
}
struct Guest { func ready() -> Bool { false }; func marker() -> String { "guest" } }
func partial(_ items: inout [Item], _ flag: Bool) -> String {
    items.append(Item())
    if flag { let items = Item(); print(items.marker()) }
    items.append(Item())
    return items[0].marker()
}
func capture(_ items: [Item], _ guests: [Guest]) -> String {
    func replace() -> String {
        let items = guests
        func picked() -> String { items[0].marker() }
        return picked()
    }
    return replace()
}
func choose(_ items: [Item], _ maybe: Item?) -> String {
    switch maybe {
    case .some(let items): return items.marker()
    case .none: return items[0].marker()
    }
}
var items = [Item()]
print(partial(&items, true), capture(items, [Guest()]), choose(items, items.first))

func conditional(_ items: [Item]) -> Bool {
    if let items = items.first, items.ready() { return true }
    return false
}
func guarding(_ items: [Item]) -> Bool {
    guard let items = items.first, items.ready() else { return false }
    return items.ready()
}
func looping(_ items: [Item]) -> Bool {
    for items in items where items.ready() { return true }
    return false
}
func choosing(_ items: [Item], _ option: Item?) -> Bool {
    switch option {
    case let .some(items) where items.ready(): return true
    default: return false
    }
}
print(conditional([Item()]),guarding([Item()]),looping([Item()]),choosing([],Item()))

func typedCapture(_ items: [Item]) -> String {
    let read = { (items: Guest) in items.marker() }
    let outer = items[0].marker()
    return read(Guest()) + outer
}
print(typedCapture([Item()]))
