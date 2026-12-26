#nullable enable
public class Native<T> where T : unmanaged {
    public void Ping() {}
}
public class Container {
    public void Select<T>(T value) where T : class? {}
}
public class Calls {
    public void Reference(Container owner) => owner.Select("text");
    public void Nullable(Container owner, string? value) => owner.Select(value);
    public void Value(Container owner) => owner.Select(42);
    public void Primitive(Native<int> owner) => owner.Ping();
    public void Generic<U>(Native<U> owner) where U : unmanaged => owner.Ping();
}
