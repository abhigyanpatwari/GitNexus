extension Child {
    func inherited() -> Int { step(base: 1) }
    func own() -> Int { step(child: 1) }
}
extension Leaf { static func inherited() -> Int { make(seed: 1) } }
extension Square { func inherited() -> Int { only(x: 1) } }
extension Pair { func bothFromExtension() -> Int { pick(3, 4) } }
