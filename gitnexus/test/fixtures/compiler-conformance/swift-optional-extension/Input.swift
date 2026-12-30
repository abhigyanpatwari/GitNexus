struct Item { func save() -> Int { 1 } }
extension Optional {
    subscript(i: String) -> Int { 0 }
}
func optional(_ xs: Optional<Array<Item>>) -> Int? { xs?[0].save() }
func plain(_ xs: Optional<[Item]>) -> Int? { xs?[0].save() }
