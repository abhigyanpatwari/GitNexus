struct Item { func save() -> Int { 1 } }
struct Other { func save() -> Int { 2 } }
struct Box {
    subscript(i: Int) -> Other { Other() }
}
