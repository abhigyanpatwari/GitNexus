struct Original { func save() -> Int { 1 } }
struct Replacement { func save() -> Int { 2 } }
struct Array<E> { subscript(i: Int) -> Original { Original() } }
func rebound(_ xs: Array<Original>) -> Int {
    let xs = [Replacement()]
    return xs[0].save()
}
func original(_ xs: Array<Original>) -> Int { xs[0].save() }
func guarded(_ xs: Array<Original>?) -> Int {
    guard let xs else { return 0 }
    let before = xs[0].save()
    do {
        let xs = [Replacement()]
        return before + xs[0].save()
    }
}
func loop(_ xs: Array<Original>) -> Int {
    for xs in [[Replacement()]] { return xs[0].save() }
    return 0
}
func closure(_ xs: Array<Original>) {
    [[Replacement()]].forEach { xs in _ = xs[0].save() }
}
