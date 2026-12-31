enum Settings { static let Service = 9 }
enum Custom {
    @propertyWrapper struct Environment {
        let wrappedValue: Int
        init(_ value: Int) { wrappedValue = value }
    }
}
final class Service {}
