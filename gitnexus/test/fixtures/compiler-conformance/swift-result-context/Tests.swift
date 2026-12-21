extension Handler {
    static func memberInt() -> Int { answer(value: 1) }
    static func memberString() -> String { return answer(value: 1) }
    static func written() -> String { let v: String = answer(value: 1); return v }
    static func qualified() -> Int { Handler.answer(value: 2) }
}
extension FirstSuite {
    func suiteCaller() -> Int { assertCorrect(input: 4) }
    func check() -> String { value(label: 2) }
}
func freeInt() -> Int { score(kind: 1) }
func freeString() -> String { return score(kind: 2) }
func readToken() -> String { token() }
