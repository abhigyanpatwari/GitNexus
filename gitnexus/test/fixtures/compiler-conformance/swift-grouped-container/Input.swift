struct Item { func save() {} }
struct Grid<T> {
    let item: Item
    subscript(i: Int) -> Item { item }
}
func plain(_ grid: Grid<Item>) { grid[0].save() }
func grouped(_ grid: (Grid<Item>)) { grid[0].save() }
func nested(_ grid: ((Grid<Item>))) { grid[0].save() }
