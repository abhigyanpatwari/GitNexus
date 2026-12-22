enum Handler {
    static func answer(value: String) -> Bool { !value.isEmpty }
    static func fromString() -> Bool { answer(value: "yes") }
    static func callHelpers() -> Int {
        prepare(seed: 1) + format(id: 2) + finish(done: 3)
    }
    static func fromConcrete() -> Int { answer(value: 1) }
    static func fromConcreteString() -> String { answer(value: 1) }
}
struct FirstSuite {}
enum Namespace { enum Handler {} }

func request() throws -> Int { 1 }
func request() throws -> String { "one" }
func fetch() async -> Int { 2 }
func fetch() async -> String { "two" }
func load() async throws -> Int { 3 }
func load() async throws -> String { "three" }

func throwing() throws -> Int { return try request() }
func forced() -> String { try! request() }
func suspended() async -> String { return await fetch() }
func both() async throws -> Int { try await load() }
func typed() async throws -> String {
    let message: String = try await load()
    return message
}
