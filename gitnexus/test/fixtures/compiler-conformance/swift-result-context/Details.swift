extension Handler {
    static func prepare(seed: Int) -> Int { seed }
    static func format(id: Int) -> Int { id }
    static func finish(done: Int) -> Int { done }
    static func answer(value: Int) -> Int { value }
}
extension FirstSuite {
    func assertCorrect(input: Int) -> Int { input }
    func value(label: Int) -> Int { label }
}
func score(kind: Int) -> Int { kind }
func token() -> Int { 1 }
