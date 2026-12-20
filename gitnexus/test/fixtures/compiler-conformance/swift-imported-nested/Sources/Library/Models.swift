public struct Entry { public func save() -> Int { 1 } }
public struct Other { public func save() -> Int { 2 } }
public struct Table { public subscript(_ i: Int) -> Other { Other() } }
public enum Shelf {
    public struct Table { public subscript(_ i: Int) -> Entry { Entry() } }
}
