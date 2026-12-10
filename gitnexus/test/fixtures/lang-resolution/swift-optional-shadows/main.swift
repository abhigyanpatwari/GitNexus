// swiftc 6.4 runs `Item.marker` in every function below except `asCastOther`,
// `loopCall`, `loopOther` (their shadow is a `Guest` array) and the `Address`
// functions at the end, which run `Address.save`.
struct Item { func marker() { print("Item") } }
struct Guest { func marker() { print("Guest") } }
struct Address { func save() { print("Address") } }
func makeGroups() -> [[Guest]] { [[Guest()]] }

// A same-name optional binding unwraps the parameter, however it is written.
func ifLetSame(_ items: [Item]?) { if let items = items { items[0].marker() } }
func ifLetShort(_ items: [Item]?) { if let items { items[0].marker() } }
func guardLet(_ items: [Item]?) { guard let items = items else { return }; items[0].marker() }
func guardShort(_ items: [Item]?) { guard let items else { return }; items[0].marker() }
func ifVar(_ items: [Item]?) { if var items = items { items[0].marker(); items.append(Item()) } }
func guardVar(_ items: [Item]?) { guard var items = items else { return }; items[0].marker(); items.append(Item()) }
func whileLet(_ items: [Item]?) { while let items = items { items[0].marker(); break } }
func caseLet(_ items: [Item]?) { if case let items? = items { items[0].marker() } }
func asCast(_ items: [Item]?) { if let items = items as? [Item] { items[0].marker() } }
func asCastOther(_ items: [Item]?, _ any: Any) { if let items = any as? [Guest] { items[0].marker() } }
func genericOptional(_ items: Optional<Array<Item>>) { if let items = items { items[0].marker() } }
func genericOptionalShort(_ items: Optional<Array<Item>>) { if let items { items[0].marker() } }
func genericOptionalGuard(_ items: Optional<Array<Item>>) { guard let items = items else { return }; items[0].marker() }
func genericArrayOptional(_ items: Array<Item>?) { if let items { items[0].marker() } }
func qualifiedOptional(_ items: Swift.Optional<Swift.Array<Item>>) { if let items { items[0].marker() } }
func implicitlyUnwrapped(_ items: [Item]!) { if case let items? = items { items[0].marker() } }

// A loop that reuses a parameter's name is not the parameter's element.
func loopSame(_ xs: [[Item]]) { for xs in xs { xs[0].marker() } }
func loopCall(_ xs: [[Item]]) { for xs in makeGroups() { xs[0].marker() } }
func loopOther(_ xs: [[Item]], _ other: [[Guest]]) { for xs in other { xs[0].marker() } }

// A written type on a condition binding is the type of the binding.
func typed(_ l: Array<Item>?, _ o: [Address]?) { if let l: [Address] = o { l[0].save() } }
func typedGuard(_ l: Array<Item>?, _ o: [Address]?) { guard let l: [Address] = o else { return }; l[0].save() }
func typedVar(_ l: Array<Item>?, _ o: [Address]?) { if var l: [Address] = o { l[0].save(); l.removeAll() } }
func typedWhile(_ l: Array<Item>?, _ o: [Address]?) { while let l: [Address] = o { l[0].save(); break } }
func typedParam(_ l: [Item], _ o: [Address]?) { if let l: [Address] = o { l[0].save() } }

let one: [Item]? = [Item()]
let addresses: [Address]? = [Address()]
ifLetSame(one); ifLetShort(one); guardLet(one); guardShort(one); ifVar(one); guardVar(one); whileLet(one)
caseLet(one); asCast(one); asCastOther(one, [Guest()]); genericOptional(one); genericOptionalShort(one)
genericOptionalGuard(one); genericArrayOptional(one); qualifiedOptional(one); implicitlyUnwrapped(one)
loopSame([[Item()]]); loopCall([]); loopOther([], [[Guest()]])
typed(nil, addresses); typedGuard(nil, addresses); typedVar(nil, addresses); typedWhile(nil, addresses)
typedParam([], addresses)
