extension Array where Element == Expected {
    func forEach(_ body: (Actual) -> Void) { body(Actual()) }
}
extension Array {
    func forEach(_ count: Int) {}
    func forEach(_ count: Int, _ body: (Expected) -> Void) {}
}
