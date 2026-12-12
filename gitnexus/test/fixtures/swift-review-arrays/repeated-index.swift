// Run with `swift repeated-index.swift` to check the subscript and both nil paths.
struct Item { func marker() -> String { "item" } }
func twice(_ xs: [Item]??) -> String { xs!![0].marker() }
func chained(_ xs: Array<Item>??) -> String { xs??[0].marker() ?? "empty" }
func regrouped(_ xs: [Item]??) -> String { (xs!)![0].marker() }
func wrapped(label xs: Optional<Optional<Array<Item>>>) -> String { xs!![0].marker() }
func variadicElement(_ xs: Item...) -> String { xs[0].marker() }

precondition(chained([Item()]) == "item")
precondition(chained(nil) == "empty")
precondition(chained(.some(nil)) == "empty")
