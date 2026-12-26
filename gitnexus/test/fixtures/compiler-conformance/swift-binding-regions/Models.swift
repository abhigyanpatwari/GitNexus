struct Existing {
    func save() {}
}

struct Record: Hashable {
    func save() {}
}

struct Store {
    func read() -> Record { Record() }
}

func load() async throws -> Record { Record() }
