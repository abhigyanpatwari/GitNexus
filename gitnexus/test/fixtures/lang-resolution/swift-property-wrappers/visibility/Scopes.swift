import SwiftUI
struct Scope {
    static let Service = 9
    @Environment(Service.self) var stored
}
struct PrivateType { @Environment(DataTypes.Hidden.self) var stored }
struct GenericShadow<Service> { @Environment(Service.self) var stored }
struct Visible { @Environment(DataTypes.PublicType.self) var stored }
