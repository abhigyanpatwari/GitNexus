struct Item { }
extension Array { func marker() -> Int { count } }
func plain(_ xs: [Item]) -> Int { xs.marker() }
func nested(_ xs: [[Item]]) -> Int { xs[0].marker() }
func generic(_ xs: Array<Array<Item>>) -> Int { xs[0].marker() }
func variadic(_ xs: Array<Item>...) -> Int { xs[0].marker() }
