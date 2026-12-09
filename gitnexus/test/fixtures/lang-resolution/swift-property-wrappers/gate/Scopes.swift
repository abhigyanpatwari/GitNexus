import SwiftUI
struct Explicit {
    @Custom.Environment(Settings.Service.self) var stored
}
struct Nested {
    typealias Environment = Custom.Environment
    @Environment(Settings.Service.self) var stored
}
struct Real {
    @Environment(Service.self) var service
}
struct Qualified {
    @SwiftUI.Environment(Service.self) var service
}
