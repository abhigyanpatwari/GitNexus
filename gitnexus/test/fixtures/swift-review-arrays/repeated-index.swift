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

func forceElement(_ xs: [Item??]) -> String { xs[0]!!.marker() }
func chainElement(_ xs: [Item??]) -> String { xs[0]??.marker() ?? "empty" }
func mixedElement(_ xs: [Item??]) -> String { xs[0]!?.marker() ?? "empty" }
func wrappedElement(_ xs: [Optional<Optional<Item>>]) -> String { xs[0]!!.marker() }
func groupedElement(_ xs: [Item??]) -> String { (xs[0]!)!.marker() }
func maybeElement(_ xs: [Item??]?) -> String { xs?[0]??.marker() ?? "empty" }
precondition(wrappedElement([Item()]) == "item")
precondition(groupedElement([Item()]) == "item")
precondition(maybeElement([Item()]) == "item")
precondition(maybeElement(nil) == "empty")
precondition(forceElement([Item()]) == "item")
precondition(chainElement([Item()]) == "item")
precondition(chainElement([nil]) == "empty")
precondition(chainElement([.some(nil)]) == "empty")
precondition(mixedElement([.some(nil)]) == "empty")
