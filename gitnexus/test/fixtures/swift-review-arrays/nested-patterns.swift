struct Item { func marker() -> String { "item" } }
struct Guest { func marker() -> String { "guest" } }

func guardFailure(_ items: [Item], _ maybe: Guest?) -> String {
    guard let items = maybe else {
        for items in items { return items.marker() }
        return "-"
    }
    return items.marker()
}

func genericSource(_ items: [Item], _ guests: Array<Guest>) -> String {
    for items in guests { return items.marker() }
    return "-"
}

func makeGuests() -> [Guest] { [Guest()] }
func outer() -> String {
    func nestedFactory(_ items: [Item]) -> String {
        let guests = makeGuests()
        for items in guests { return items.marker() }
        return "-"
    }
    return nestedFactory([])
}

print(guardFailure([Item()], nil), guardFailure([], Guest()), genericSource([], [Guest()]), outer())
