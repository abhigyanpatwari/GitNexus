import SwiftData
enum Spelling {
    struct Array<T> {}
    struct Invalid { @Query var items: Array<Product> }
    struct Valid { @Query var items: Swift.Array<Product> }
}
