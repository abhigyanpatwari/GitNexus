struct Outer { func mark() { print("Outer") } }
struct Actual { func mark() { print("Actual") } }
struct Expected: Hashable { func mark() { print("Expected") } }

struct Set<T>: Sequence {
    func makeIterator() -> IndexingIterator<[Actual]> { [Actual()].makeIterator() }
}
enum Packet {
    case some(Actual)
    case none
}
func overload(_ value: Outer, _ records: [Expected]) {
    value.mark()
    records.forEach { value in value.mark() }
    value.mark()
}
func noShadow(_ records: [Expected]) {
    records.forEach { fresh in fresh.mark() }
}
func declared(_ value: Outer, _ records: [Expected]) {
    records.forEach { (value: Actual) in value.mark() }
    value.mark()
}
func ordinary(_ value: Outer, _ records: [Actual]) {
    records.forEach { value in value.mark() }
    value.mark()
}
func sameNameLoop(_ items: [Actual]) {
    items.forEach { items in items.mark() }
}
func optionalCallback(_ value: Outer, _ records: [Expected]?) {
    records?.forEach { value in value.mark() }
    value.mark()
}
func custom(_ value: Outer, _ records: Set<Expected>) {
    for value in records { value.mark() }
    value.mark()
}
func standard(_ value: Outer, _ records: Swift.Set<Expected>) {
    for value in records { value.mark() }
    value.mark()
}
func pattern(_ value: Outer, _ box: Packet) {
    if case .some(let value) = box { value.mark() }
    value.mark()
}
func switched(_ value: Outer, _ box: Packet) {
    switch box {
    case .some(let value): value.mark()
    case .none: break
    }
    value.mark()
}
func unicode(_ cél: Actual, _ données: [Actual]) {
    for cél in données { cél.mark() }
    cél.mark()
}
func unicodeType(_ value: Outer, _ données: [Élément]) {
    for value in données { value.mark() }
    value.mark()
}
struct Élément { func mark() { print("Élément") } }
