extension Parent {
    func load(_ value: Int) -> Derived { Derived() }
}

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
func valueIf(_ flag: Bool) -> Int {
    if flag { score(kind: 5) } else { score(kind: 6) }
}
func returnedIf(_ a: Bool, _ b: Bool) -> String {
    return if a { score(kind: 7) } else if b { score(kind: 8) } else { score(kind: 9) }
}
func valueSwitch(_ key: Int) -> Int {
    return switch key {
    case 0: score(kind: 10)
    default: score(kind: 11)
    }
}
