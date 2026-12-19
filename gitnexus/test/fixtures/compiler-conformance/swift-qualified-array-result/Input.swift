struct Item { func save() {} }
struct Other { func save() {} }
struct Array<T> { subscript(_ i: Int) -> Other { Other() } }
func make() -> Swift.Array<Item> { [] }
func test() { make()[0].save() }
func assigned() { let items = make(); items[0].save() }
func grouping(_ source: (Swift.Array<Item>)) { source[0].save() }
