struct Item { func marker() {} }
struct Guest { func marker() {} }
func optionalCapture(_ xs: [Item], _ replacement: [Guest?]) {
    let pick = { [xs = replacement] in xs[0].marker() }
    pick()
}
func optionalLocal(_ xs: [Item]?, _ replacement: [Guest]?) {
    guard let xs else { return }
    do {
        let xs = replacement
        xs[0].marker()
    }
}
