struct Item { func save() {} }
struct Other { func save() {} }

struct Grid {
    private subscript(i: Int) -> Other { Other() }
    func inside() { self[0].save() }
}
extension Grid {
    func sameFile() { self[0].save() }
}

struct Owner {
    private struct Grid {
        subscript(i: Int) -> Item { Item() }
    }
}
extension Owner {
    private func short(_ grid: Grid) { grid[0].save() }
    private func qualified(_ grid: Owner.Grid) { grid[0].save() }
}
struct Another {
    private struct Grid {
        subscript(i: Int) -> Other { Other() }
    }
}
extension Another {
    private func separate(_ grid: Grid) { grid[0].save() }
}

func outside(_ grid: Grid) { grid[0].save() }
extension Owner {
    private func generic<Grid>(_ grid: Grid) { grid[0].save() }
}
