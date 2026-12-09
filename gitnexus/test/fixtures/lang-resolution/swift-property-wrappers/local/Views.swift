import SwiftUI
struct Shadow { @Environment(Settings.Service.self) var stored }
struct Qualified { @SwiftUI.Environment(Service.self) var service }
