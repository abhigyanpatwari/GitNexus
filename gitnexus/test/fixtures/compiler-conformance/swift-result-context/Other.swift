extension Handler {
    static func answer(value: Int) -> String { String(value) }
}
extension FirstSuite {
    func value(label: Int) -> String { String(label) }
}
func score(kind: Int) -> String { String(kind) }
extension Namespace.Handler {
    static func prepare(seed: Int) -> Int { -1 }
    static func format(word: Int) -> Int { -2 }
    static func finish(done: Int) -> Int { -3 }
    static func answer(value: Int) -> String { String(value) }
}
struct OtherSuite {
    func assertCorrect(input: Int) -> Int { -4 }
    func value(label: Int) -> Int { label }
}
func token() -> String { "one" }
