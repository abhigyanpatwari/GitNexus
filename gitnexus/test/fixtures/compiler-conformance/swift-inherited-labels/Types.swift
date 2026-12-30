class Base { func step(base value: Int) -> Int { value } }
class Child: Base { func step(child value: Int) -> Int { value + 1 } }

class Body: Base {
    func step(child value: Int) -> Int { value + 2 }
    func inherited() -> Int { step(base: 1) }
    func own() -> Int { step(child: 1) }
}

class Root { static func make(seed: Int) -> Int { seed } }
class Leaf: Root { static func make(name: String) -> Int { 0 } }

class Shape { func only(x: Int) -> Int { x } }
class Square: Shape { func only(y: Int) -> Int { y } }

class Picker {
    func pick(_ value: Int) -> Int { value }
    func pick(_ first: Int, _ second: Int) -> Int { first + second }
}
class Pair: Picker {
    func pick(_ value: String) -> Int { 0 }
    func both() -> Int { pick(1, 2) }
}
