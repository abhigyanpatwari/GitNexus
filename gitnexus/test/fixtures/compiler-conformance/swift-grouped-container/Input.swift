struct Item { func save() {} }
struct Grid<T> {
    let item: Item
    subscript(i: Int) -> Item { item }
}
func plain(_ grid: Grid<Item>) { grid[0].save() }
func grouped(_ grid: (Grid<Item>)) { grid[0].save() }
func nested(_ grid: ((Grid<Item>))) { grid[0].save() }
struct Defaulted {
    subscript(i: Int, by step: Int /* step */ = 1) -> Item { Item() }
}
func commented(_ values: Defaulted) { values[0].save() }
