enum Handler {
    static func callHelpers() -> Int {
        prepare(seed: 1) + format(id: 2) + finish(done: 3)
    }
    static func fromConcrete() -> Int { answer(value: 1) }
    static func fromConcreteString() -> String { answer(value: 1) }
}
struct FirstSuite {}
enum Namespace { enum Handler {} }
