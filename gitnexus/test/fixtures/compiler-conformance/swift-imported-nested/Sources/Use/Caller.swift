import Library
func unrelated<Shelf>(_ value: Shelf) {}
func nested(_ value: Shelf.Table) -> Int { value[0].save() }
func topLevel(_ value: Table) -> Int { value[0].save() }

struct Decoy { func save() -> Int { 3 } }
struct Entry { func save() -> Int { 4 } }
extension Library.Entry {
    func wrapped() -> Int { save() }
    func explicitReceiver() -> Int { self.save() }
}
