class Base {}
class Derived: Base {}
struct Product {}
protocol Model {}
struct Verified: Model {}
final class Box<T> {}
final class OneBound<T: Base, U> {}
final class ClassBound<T: Base> {}
final class ProtoBound<T: Model> {}
final class WhereBound<T> where T: Base {}
final class SameType<T> where T == Base {}
final class Pair<T, U> {}
struct Wrapped<T> {}
extension Wrapped: Model where T: Model {}
struct Extended {}
extension Extended: Model {}
