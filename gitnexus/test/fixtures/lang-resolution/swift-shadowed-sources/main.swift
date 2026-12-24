// Every function shadows its `[Item]` parameter `items`. swiftc 6.4 binds each
// `items` to what its own initializer or iterated expression says, so every
// `marker()` below runs `Guest.marker` except `forSame`, `ifLetSame` and
// `closureSame`, which iterate the parameter itself, and `clauses` and
// `clausesGuard`, whose earlier clause rebinds `groups`: those run `Item.marker`.
// `initSeesParameter`, `beforeDeclaration` and `ifLetBodyAndAfter` run both; `varShadow` runs
// `Guest.marker`. The enum functions run `Guest.marker`, except `enumSecond` (`Item.marker`) and
// `Wrapper.inside` (`Address.marker`).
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
func ifGenericOptional(_ items: [Item], _ option: Optional<Guest>) { if let items = option { items.marker() } }
func ifQualifiedOptional(_ items: [Item], _ option: Swift.Optional<Guest>) { if let items = option { items.marker() } }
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

// A local is not in scope inside its own initializer: the parameter is read there and
// before the declaration, the local after it. Each of these runs both markers.
func initSeesParameter(_ items: [Item], _ guests: [Guest]) { let items: [Guest] = { items[0].marker(); return guests }(); items[0].marker() }
func beforeDeclaration(_ items: [Item], _ guests: [Guest]) { items[0].marker(); let items = guests; items[0].marker() }
func ifLetBodyAndAfter(_ items: [Item], _ guests: [Guest]) { if let items = guests.first { items.marker() }; items[0].marker() }
func varShadow(_ items: [Item], _ guests: [Guest]) { var items = guests; items[0].marker(); items.removeAll() }

// A member call leaves the first local untyped. The next pattern takes
// its own source, which may be independent of that local.
struct Factory { func make() -> [Guest] { [Guest()] } }
func nestedOptional(_ items: [Item], _ helper: Factory, _ maybe: Guest?) {
    let items = helper.make()
    if let items = maybe { items.marker() }
    _ = items
}
func nestedLoop(_ items: [Item], _ helper: Factory, _ guests: [Guest]) {
    let items = helper.make()
    for items in guests { items.marker() }
    _ = items
}
func nestedUnknown(_ items: [Item], _ helper: Factory) {
    let items = helper.make()
    if let items = items.first { items.marker() }
}

// Enum payloads: the subject's own enum decides the payload type, never another
// enum that has a case of the same name.
struct Address { func marker() { print("Address") } }
struct Wrapper {
    enum Inner { case wrapped(Address) }
    enum Kind { case w(Guest) }
    func inside(_ items: [Item], _ e: Inner) { switch e { case .wrapped(let items): items.marker() } }
}
extension Wrapper { enum Extra { case w(Guest) } }
enum Inner { case wrapped(Guest) }
enum Pair { case pair(first: Guest, second: Item) }
enum Tree { indirect case node(Guest) }
enum Several { case none1, some1(Guest) }
func enumSameName(_ items: [Item], _ e: Inner) { switch e { case .wrapped(let items): items.marker() } }
func enumNested(_ items: [Item], _ k: Wrapper.Kind) { switch k { case .w(let items): items.marker() } }
func enumExtension(_ items: [Item], _ x: Wrapper.Extra) { switch x { case .w(let items): items.marker() } }
func enumFirst(_ items: [Item], _ p: Pair) { switch p { case .pair(let items, _): items.marker() } }
func enumSecond(_ items: [Item], _ p: Pair) { switch p { case .pair(_, let items): items.marker() } }
func enumIndirect(_ items: [Item], _ t: Tree) { switch t { case .node(let items): items.marker() } }
func enumSeveral(_ items: [Item], _ s: Several) { switch s { case .some1(let items): items.marker() default: break } }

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
enumSameName([], .wrapped(Guest())); enumNested([], .w(Guest())); enumExtension([], .w(Guest()))
enumFirst([], .pair(first: Guest(), second: Item())); enumSecond([], .pair(first: Guest(), second: Item()))
enumIndirect([], .node(Guest())); enumSeveral([], .some1(Guest())); Wrapper().inside([], .wrapped(Address()))
initSeesParameter([Item()], [Guest()]); beforeDeclaration([Item()], [Guest()]); ifLetBodyAndAfter([Item()], [Guest()]); varShadow([], [Guest()])
nestedOptional([], Factory(), Guest())
nestedLoop([], Factory(), [Guest()])
nestedUnknown([], Factory())
