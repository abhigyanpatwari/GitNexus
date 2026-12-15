struct Item { func marker() {} }
struct Optional<T> {}
func customOptional(_ xs: Optional<Array<Item>>) { xs?[0].marker() }
