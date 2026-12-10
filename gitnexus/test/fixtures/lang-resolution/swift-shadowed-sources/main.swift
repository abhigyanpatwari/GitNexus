// Every function shadows its `[Item]` parameter `items`. swiftc 6.4 binds each
// `items` to what its own initializer or iterated expression says, so every
// `marker()` below runs `Guest.marker` except `forSame`, `ifLetSame` and
// `closureSame`, which iterate the parameter itself, and `clauses` and
// `clausesGuard`, whose earlier clause rebinds `groups`: those run `Item.marker`.
struct Item { func marker() { print("Item") } }
struct Guest { func marker() { print("Guest") } }
struct Holder { var items: [Guest] = [Guest()] }
protocol Marked { func marker() }
extension Guest: Marked {}
enum Failure: Error { case wrapped(Guest) }
func nextGuest() -> Guest? { Guest() }
func makeGuests() -> [Guest] { [Guest()] }

func forSame(_ items: [Item]) { for items in items { items.marker() } }
func forOther(_ items: [Item], _ guests: [Guest]) { for items in guests { items.marker() } }
func forMember(_ items: [Item], _ other: Holder) { for items in other.items { items.marker() } }
func forTuple(_ items: [Item], _ pairs: [(Guest, Int)]) { for (items, n) in pairs { items.marker(); _ = n } }
func forCase(_ items: [Item], _ optionals: [Guest?]) { for case let items? in optionals { items.marker() } }
func forCall(_ items: [Item]) { for items in makeGuests() { items.marker() } }
func forLiteral(_ items: [Item]) { for items in [Guest()] { items.marker() } }
func forLocal(_ items: [Item]) { let guests: [Guest] = makeGuests(); for items in guests { items.marker() } }
func forUntypedLocal(_ items: [Item]) { let guests = makeGuests(); for items in guests { items.marker() } }
func forShadowedSource(_ items: [Item], _ guests: [Item]) { let guests: [Guest] = makeGuests(); for items in guests { items.marker() } }
func whileLet(_ items: [Item]) { while let items = nextGuest() { items.marker(); break } }
func ifLetSame(_ items: [Item]) { if let items = items.first { items.marker() } }
func ifLetOther(_ items: [Item], _ guests: [Guest]) { if let items = guests.first { items.marker() } }
func ifLetCall(_ items: [Item]) { if let items = nextGuest() { items.marker() } }
func guardLetOther(_ items: [Item], _ guests: [Guest]) { guard let items = guests.first else { return }; items.marker() }
func ifCase(_ items: [Item], _ o: Guest?) { if case .some(let items) = o { items.marker() } }
func switchOther(_ items: [Item], _ o: Guest?) { switch o { case .some(let items): items.marker(); case .none: break } }
func switchCast(_ items: [Item], _ a: Any) { switch a { case let items as Guest: items.marker(); default: break } }
func catchPayload(_ items: [Item]) { do { throw Failure.wrapped(Guest()) } catch Failure.wrapped(let items) { items.marker() } catch {} }
func closureSame(_ items: [Item]) { items.forEach { items in items.marker() } }
func closureOther(_ items: [Item], _ guests: [Guest]) { guests.forEach { items in items.marker() } }
func closureReduce(_ items: [Item], _ guests: [Guest]) { _ = guests.reduce(0) { n, items in items.marker(); return n } }
func tupleLetOther(_ items: [Item], _ t: (Guest, Int)) { let (items, _) = t; items.marker() }
func tupleLetCall(_ items: [Item]) { let (items, _) = (Guest(), 1); items.marker() }
func clauses(_ groups: [Guest], _ items: [Item], _ pools: [[Item]]) { if let groups = pools.first, let items = groups.first { items.marker() } }
func clausesGuard(_ groups: [Guest], _ items: [Item], _ pools: [[Item]]) { guard let groups = pools.first, let items = groups.first else { return }; items.marker() }

// Annotation shapes the scope query does not type (thread: tuple, function,
// opaque, existential, dictionary sugar, parenthesised array).
func parenArray(_ items: [Item], _ guests: [Guest]) { let items: ([Guest]) = guests; items[0].marker() }
func tupleDecl(_ items: [Item]) { let (items, n): ([Guest], Int) = (makeGuests(), 1); items[0].marker(); _ = n }
func dictSugar(_ items: [Item]) { let items: [String: Guest] = ["a": Guest()]; items["a"]!.marker() }
func tupleType(_ items: [Item], _ pair: (Guest, Int)) { let items: (Guest, Int) = pair; items.0.marker() }
func functionType(_ items: [Item], _ make: @escaping () -> Guest) { let items: () -> Guest = make; items().marker() }
func opaqueType(_ items: [Item], _ guest: Guest) { let items: some Marked = guest; items.marker() }
func existentialType(_ items: [Item], _ guest: Guest) { let items: any Marked = guest; items.marker() }
// Annotation shapes the query does type as the outer generic name.
func genericArray(_ items: [Item], _ guests: Array<Guest>) { let items: Array<Guest> = guests; items[0].marker() }
func genericDictionary(_ items: [Item], _ guests: Dictionary<String, Guest>) { let items: Dictionary<String, Guest> = guests; items["a"]!.marker() }
func genericOptional(_ items: [Item], _ guest: Guest?) { let items: Optional<Guest> = guest; items?.marker() }

forSame([Item()]); forOther([], [Guest()]); forMember([], Holder()); forTuple([], [(Guest(), 1)])
forCase([], [Guest()]); forCall([]); forLiteral([]); forLocal([]); forUntypedLocal([]); forShadowedSource([], [])
whileLet([]); ifLetSame([Item()]); ifLetOther([], [Guest()]); ifLetCall([]); guardLetOther([], [Guest()])
ifCase([], Guest()); switchOther([], Guest()); switchCast([], Guest()); catchPayload([])
closureSame([Item()]); closureOther([], [Guest()]); closureReduce([], [Guest()])
tupleLetOther([], (Guest(), 1)); tupleLetCall([]); clauses([], [], [[Item()]]); clausesGuard([], [], [[Item()]])
parenArray([], [Guest()]); tupleDecl([]); dictSugar([]); tupleType([], (Guest(), 1)); functionType([], { Guest() })
opaqueType([], Guest()); existentialType([], Guest())
genericArray([], [Guest()]); genericDictionary([], ["a": Guest()]); genericOptional([], Guest())
