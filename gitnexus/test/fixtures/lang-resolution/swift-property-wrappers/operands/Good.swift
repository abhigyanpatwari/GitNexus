import SwiftUI
import SwiftData
struct Eastern { @SwiftUI.Environment(East.Service.self) var stored }
struct Western { @Environment((West.Service.self)) var stored }
struct Objects { @SwiftUI.ObservedObject var model: West.Service }
struct Rows { @SwiftData.Query var items: Swift.Array<East.Service> }
struct Generic { @Environment(Box<Product>.self) var box }
struct NestedGeneric { @Environment(Pair<Box<Product>, West.Service>.self) var pair }
struct Escaped { @Environment(West.`Service`.self) var model }
struct Specialized { @SwiftUI.Environment<West.Service>(West.Service.self) var stored }
struct Constrained { @Environment(Restricted<Verified>.self) var model }
struct EmptyArguments {
    @ObservedObject() var model: West.Service
    @Query() var products: [Product]
}
struct ActorConsumer { @MainActor @ObservedObject var model: Worker }
