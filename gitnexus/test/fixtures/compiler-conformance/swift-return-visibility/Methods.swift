extension Picker {
    func pick(_ value: Int) -> Derived { Derived() }
    func read(_ value: Int) -> String { "one" }
}

func score(kind: Int) -> Int { kind }
func score(kind: Int) -> String { "one" }

func conditional(_ flag: Bool) -> Int {
    if flag { return score(kind: 1) }
    return 0
}
func guarded(_ flag: Bool) -> String {
    guard flag else { return score(kind: 2) }
    return ""
}
func loop(_ count: Int) -> Int {
    for i in 0..<count {
        if i > 0 { return score(kind: 3) }
    }
    return 0
}
func choice(_ key: Int) -> String {
    switch key {
    case 0: return score(kind: 4)
    default: return ""
    }
}
