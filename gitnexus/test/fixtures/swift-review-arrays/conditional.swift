#if false /* disabled /* nested */ */
struct Array<Element> {}
#endif
struct Item { func marker() -> String { "item" } }
func throughStandard(_ xs: Array<Item>) -> String { xs[0].marker() }
print(throughStandard([Item()]))
