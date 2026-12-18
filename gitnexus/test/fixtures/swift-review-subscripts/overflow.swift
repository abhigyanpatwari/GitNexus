struct Good { func save() {} }
struct Small { subscript(_ i: Int32) -> Good { Good() } }
struct Wide { subscript(_ i: Int) -> Good { Good() } }
struct Unsigned { subscript(_ i: UInt) -> Good { Good() } }
func fixedOverflow(_ x: Small) { x[2147483648].save() }
func nativeOverflow(_ x: Wide) { x[9223372036854775808].save() }
func unsignedOverflow(_ x: Unsigned) { x[18446744073709551616].save() }
