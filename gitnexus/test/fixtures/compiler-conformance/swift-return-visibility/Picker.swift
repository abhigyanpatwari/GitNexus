class Base {}
class Derived: Base {}

struct Picker {
    private func pick(_ value: Int) -> Base { Base() }
    private func read(_ value: Int) -> Int { value }
    func ownResult(_ p: Picker) -> Int { p.read(1) }
    func inside(_ p: Picker) -> Base { p.pick(1) }
}

extension Picker {
    func extendedResult(_ p: Picker) -> Int { p.read(2) }
    func sameFileExtension(_ p: Picker) -> Base { p.pick(2) }
}

func unrelated(_ p: Picker) -> Base { p.pick(3) }
struct Other {
    func outside(_ p: Picker) -> Base { p.pick(4) }
}

class Parent {
    private func load(_ value: Int) -> Base { Base() }
}
class Child: Parent {
    func fromChild() -> Base { load(1) }
}
extension Child {
    func fromExtension() -> Base { load(2) }
}
