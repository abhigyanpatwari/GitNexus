struct Bad { func save() {} }
class OnlyClass { class subscript(_ i: Int) -> Bad { Bad() } }
struct OnlyStatic { static subscript(_ i: Int) -> Bad { Bad() } }
func classOnInstance(_ c: OnlyClass) { c[0].save() }
func staticOnInstance(_ s: OnlyStatic) { s[0].save() }
