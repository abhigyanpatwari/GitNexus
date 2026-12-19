struct Original { func save() -> Int { 1 } }
struct Alias { func save() -> Int { 2 } }

struct Scope {
    func Alias() -> Original { Original() }

    func rebound(_ items: Array<Alias>) -> Int {
        let items = [Alias()]
        return items[0].save()
    }
}

func outside(_ items: Array<Original>) -> Int {
    let items = [Alias()]
    return items[0].save()
}
