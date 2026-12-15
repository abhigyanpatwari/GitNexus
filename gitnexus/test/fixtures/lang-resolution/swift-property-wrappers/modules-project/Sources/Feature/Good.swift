import Support
struct Reexport { @Environment(Support.Catalog.Service.self) var stored }
struct ImportedRoot { @SwiftUI.Environment(Catalog.Service.self) var stored }
