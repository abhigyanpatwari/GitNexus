@propertyWrapper public struct Environment<T> {
    public let wrappedValue: T
    public init(_ type: T.Type) { fatalError() }
}
public class ObservedObject {}
