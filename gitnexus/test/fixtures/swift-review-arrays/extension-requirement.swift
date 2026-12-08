struct Item {}
struct Guest {}
extension Array where Element == Guest { func restricted() {} }
func constraintMismatch(_ items: [Item]) { items.restricted() }
