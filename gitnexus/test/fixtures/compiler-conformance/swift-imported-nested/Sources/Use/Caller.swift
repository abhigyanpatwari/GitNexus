import Library
func unrelated<Shelf>(_ value: Shelf) {}
func nested(_ value: Shelf.Table) -> Int { value[0].save() }
func topLevel(_ value: Table) -> Int { value[0].save() }

struct Decoy { func save() -> Int { 3 } }
extension Library.Entry {
    func wrapped() -> Int { save() }
}
