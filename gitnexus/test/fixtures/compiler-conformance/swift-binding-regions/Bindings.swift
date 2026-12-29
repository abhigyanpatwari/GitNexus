func setLoop(_ value: Existing, _ records: Set<Record>) {
    value.save()
    for value in records { value.save() }
    value.save()
}

func slice(_ records: Swift.ArraySlice<Record>) {
    for value in records { value.save() }
}

func contiguous(_ records: ContiguousArray<Record>) {
    for value in records { value.save() }
}

func dictionary(_ value: Existing, _ records: [String: Record]) {
    for entry in records {
        let (_, value) = entry
        value.save()
    }
    value.save()
}

func enumerated(_ value: Existing, _ records: [Record]) {
    for (_, value) in records.enumerated() { value.save() }
    value.save()
}

func member(_ value: Existing, _ store: Store, _ useStore: Bool) {
    if useStore {
        let value = store.read()
        value.save()
    }
    value.save()
}

func asynchronous(_ value: Existing, _ refresh: Bool) async throws {
    if refresh {
        let value = try await load()
        value.save()
    }
    value.save()
}

func guarded(_ value: Existing?, _ record: Record??) {
    guard let value = record else { return }
    if let unwrapped = value { unwrapped.save() }
}

func capture(_ value: Existing?, _ record: Record?) {
    let work = { [value = record] in
        if let saved = value { saved.save() }
    }
    work()
}

func unwrap(_ value: Optional<Record>) {
    if let value = value { value.save() }
}

func unwrapShort(_ value: Optional<Record>) {
    if let value { value.save() }
}

func unwrapQualified(_ value: Swift.Optional<Record>) {
    guard let value else { return }
    value.save()
}

func unwrapAlias(_ source: Optional<Record>) {
    if let value = source { value.save() }
}
