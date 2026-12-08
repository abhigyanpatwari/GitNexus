struct Good { func save() -> String { "good" } }
struct Bad { func save() -> String { "bad" } }
struct Array<T> { subscript(_ i: Int) -> Good { Good() } }
func escapedType(_ x: `Array`<Bad>) -> String { x[0].save() }
func ordinaryType(_ x: Array<Bad>) -> String { x[0].save() }
print(escapedType(Array<Bad>()), ordinaryType(Array<Bad>()))
