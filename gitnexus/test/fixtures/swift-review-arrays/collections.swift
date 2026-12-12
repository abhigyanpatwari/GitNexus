struct Item { func marker() -> String { "item" } }
struct Guest { func marker() -> String { "guest" } }

func genericOptional(_ xs: Optional<Array<Item>>) -> String { xs?[0].marker() ?? "nil" }
func qualifiedOptional(_ xs: Swift.Optional<Swift.Array<Item>>) -> String { xs![0].marker() }
func loop(_ xs: Array<Item>) -> String {
    func readElement() -> String {
        for xs in xs { return xs.marker() }
        return "-"
    }
    return readElement()
}
func variadicLoop(_ xs: Array<Item>...) -> String {
    for xs in xs { return xs[0].marker() }
    return "-"
}
func localAlias(_ xs: [Item], _ replacement: [Guest]) -> String {
    func aliasBody() -> String {
        let xs = replacement
        func localPick() -> String { xs[0].marker() }
        return localPick()
    }
    return aliasBody()
}
func captureAlias(_ xs: [Item], _ replacement: [Guest]) -> String {
    let pick = { [xs = replacement] in xs[0].marker() }
    return pick()
}
func optionalAfterGuard(_ xs: [Item]?) -> String {
    guard let xs else { return "nil" }
    return xs[0].marker()
}
func conditionalUnwrap(_ xs: [Item]?) -> String {
    if let xs, xs[0].marker() == "item" { return xs[0].marker() }
    return "nil"
}
let items = [Item()]
print(genericOptional(items), qualifiedOptional(items), loop(items), variadicLoop(items))
print(localAlias(items, [Guest()]), captureAlias(items, [Guest()]), optionalAfterGuard(items), conditionalUnwrap(items))
func groupedUnwrap(_ xs: [Item]?) -> String {
    guard let xs = ((xs)) else { return "nil" }
    return xs[0].marker()
}
