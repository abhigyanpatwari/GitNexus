struct Item { func marker() {} }
func missingSugar(_ xs: [Item]?) { xs[0].marker() }
func missingSugarElement(_ xs: [Item?]) { xs[0].marker() }
func missingWrapped(_ xs: Optional<Array<Item>>) { xs[0].marker() }
func shadowStillOptional(_ xs: [Item]?) {
    guard let xs else { return }
    do {
        let xs: [Item]? = nil
        xs[0].marker()
    }
}
