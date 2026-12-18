struct Item { func marker() -> String { "item" } }
struct Guest { func marker() -> String { "guest" } }
func constructorCapture(_ xs: [Item]) -> String {
    let pick = { [xs = Guest()] in xs.marker() }
    return pick()
}
func tupleCapture(_ xs: [Item], _ pair: (Guest, Int)) -> String {
    let pick = { [xs = pair.0] in xs.marker() }
    return pick()
}
func originalTupleCapture(_ xs: [Item], _ pair: (Item, Int)) -> String {
    let pick = { [xs = pair.0] in xs.marker() }
    return pick()
}
func literalCapture(_ xs: [Item], _ guest: Guest) -> String {
    let pick = { [xs = [guest]] in xs[0].marker() }
    return pick()
}
print(constructorCapture([]), tupleCapture([], (Guest(), 0)), originalTupleCapture([], (Item(), 0)), literalCapture([], Guest()))
func nonoptionalReplacement(_ xs: [Item?], _ replacement: [Guest]) -> String {
    let pick = { [xs = replacement] in xs[0].marker() }
    return pick()
}
func makeGuest() -> Guest { Guest() }
func factoryCapture(_ xs: [Item]) -> String {
    let pick = { [xs = makeGuest()] in xs.marker() }
    return pick()
}
print(nonoptionalReplacement([], [Guest()]), factoryCapture([]))
