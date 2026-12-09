enum East { final class Service {} }
enum West { final class Service {} }
struct Product {}
final class Service {}
final class Box<T> {}
final class Pair<T, U> {}
protocol Model {}
final class Restricted<T: Model> {}
enum Settings { static let Service = 9 }
struct Verified: Model {}
actor Worker {}
@propertyWrapper struct Boxed<T> { var wrappedValue: T }
