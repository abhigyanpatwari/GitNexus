import SwiftData
struct Visible { @Query(sort: \Product.name) var rows: [Product] }
struct Hidden { @Query(sort: \Product.secret) var rows: [Product] }
struct FileHidden { @Query(sort: \Product.fileSecret) var rows: [Product] }
struct StaticKey { @Query(sort: \Product.shared) var rows: [Product] }
struct Getter { @Query(sort: \Product.editable) var rows: [Product] }
struct VisibleInferred { @Query(sort: \.name) var rows: [Product] }
struct HiddenInferred { @Query(sort: \.secret) var rows: [Product] }
