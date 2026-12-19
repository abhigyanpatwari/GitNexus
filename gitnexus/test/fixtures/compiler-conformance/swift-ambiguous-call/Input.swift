struct Store { func mark(_ i: Int?) -> Int { 1 }; func mark(_ x: String?) -> Int { 2 } }
func bad(_ xs: [Store]) -> Int { xs[0].mark(nil) }

struct Packet<T> { let value: T }
func pick(_ input: Packet<Int>) -> Int { input.value }
func pick(_ input: Packet<Int>) -> String { String(input.value) }
func undecided(_ packet: Packet<Int>) { _ = pick(packet) }
