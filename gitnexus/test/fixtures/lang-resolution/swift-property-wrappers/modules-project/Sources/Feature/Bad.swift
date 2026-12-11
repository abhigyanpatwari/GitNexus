import SwiftUI
import CustomKit
import Support
struct Competing { @Environment(Catalog.Service.self) var stored }
struct Qualified { @SwiftUI.Environment(Catalog.Service.self) var stored }
struct Hidden { @SwiftUI.Environment(Support.Catalog.Hidden.self) var stored }
