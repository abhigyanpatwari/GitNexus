struct Good { func save() -> String { "good" } }
struct Bad { func save() -> String { "bad" } }
struct Bag { subscript(_ i: Int8) -> Bad { Bad() } }
extension Bag { struct Key {}; subscript(_ i: Int) -> Good { Good() } }
func oneLine(_ bag: Bag) -> String { bag[0].save() }
struct Foo { struct Inner { subscript(_ i: Int8) -> Bad { Bad() } } }
struct Other {}
extension Other { struct Inner { subscript(_ i: Int) -> Bad { Bad() } } }
extension Foo.Inner { subscript(_ i: Int) -> Good { Good() } }
func qualifiedInner(_ bag: Foo.Inner) -> String { bag[0].save() }
func otherInner(_ bag: Other.Inner) -> String { bag[0].save() }
struct Wide { subscript(_ i: Int) -> Good { Good() } }
struct Unsigned { subscript(_ i: UInt) -> Good { Good() } }
func wideInt(_ x: Wide) -> String { x[2147483648].save() }
func wideUInt(_ x: Unsigned) -> String { x[18446744073709551615].save() }
struct Defaulted { subscript(_ i: Int, _ j: Int = 0) -> Good { Good() } }
func defaultIndex(_ x: Defaulted) -> String { x[0].save() }
class ClassAndInstance {
    class subscript(_ i: Int) -> Bad { Bad() }
    subscript(_ i: Int) -> Good { Good() }
}
func instanceIndex(_ x: ClassAndInstance) -> String { x[0].save() }
print(oneLine(Bag()), qualifiedInner(Foo.Inner()), otherInner(Other.Inner()))
print(Int.bitWidth, UInt.bitWidth, wideInt(Wide()), wideUInt(Unsigned()), defaultIndex(Defaulted()), instanceIndex(ClassAndInstance()))
