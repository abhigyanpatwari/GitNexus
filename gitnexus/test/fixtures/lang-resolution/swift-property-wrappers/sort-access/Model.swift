import SwiftData
struct Product {
  let name = "visible"
  private let secret = "private"
  fileprivate let fileSecret = "file"
  static let shared = "static"
  private(set) var editable = "visible getter"
  struct Nested { @Query(sort: \Product.secret) var rows: [Product] }
}
struct FileLocal { @Query(sort: \Product.fileSecret) var rows: [Product] }
