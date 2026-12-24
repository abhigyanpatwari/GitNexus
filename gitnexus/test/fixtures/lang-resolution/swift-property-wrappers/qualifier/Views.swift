import SwiftUI
struct Container {
    typealias SwiftUI = Custom
    @SwiftUI.Environment(Settings.Service.self) var stored
}
struct Visible { @SwiftUI.Environment(Service.self) var service }
