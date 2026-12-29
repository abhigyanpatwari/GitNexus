import SwiftUI
import SwiftData
struct MissingOwner { @Environment(Missing.Service.self) var stored }
struct MissingMember { @Environment(West.Product.self) var stored }
struct NotGeneric { @Environment(Service<Product>.self) var stored }
struct MissingArg { @Environment(Box<Missing>.self) var stored }
struct WrongArity { @Environment(Pair<Product>.self) var stored }
struct Unspecialized { @Environment(Box.self) var stored }
struct Constraint { @Environment(Restricted<Product>.self) var stored }
struct UnknownRow { @Query var items: [Missing.Product] }
struct UnknownObject { @StateObject var model: Missing.Service }
struct NonType { @SwiftUI.Environment(Settings.Service.self) var stored }
struct WrongAnnotation { @Environment(Service.self) var stored: Product }
struct ValueObject { @ObservedObject var model: Product }
struct WrongWrapperArg { @Environment<East.Service>(West.Service.self) var stored }
struct WrongSort { @Query(sort: \Product.missing) var items: [Product] }
struct Repeated { @Environment(Service.self) @Environment(Service.self) var stored }
struct ObjectArgument { @ObservedObject(missing: 42) var model: West.Service }
struct ObjectValue { @StateObject var model: West.Service = 42 }
struct EnvironmentValue { @Environment(West.Service.self) var stored: West.Service = 42 }
struct StackedUser { @EnvironmentObject @Boxed var model: Service }
struct InvalidMetatype { @Environment(99) var model: Service }
struct MissingAnnotation { @ObservedObject var model }
