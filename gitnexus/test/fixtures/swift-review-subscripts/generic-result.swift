struct Element { func save() -> String { "global" } }
struct Good { func save() -> String { "good" } }
struct Container<Element> { let value: Element }
extension Container { subscript(_ i: Int) -> Element { value } }
func genericResult(_ t: Container<Good>) -> String { t[0].save() }
print(genericResult(Container(value: Good())))
struct Plain {}
extension Plain { subscript(_ i: Int) -> Element { Element() } }
func concreteResult(_ t: Plain) -> String { t[0].save() }
print(concreteResult(Plain()))
