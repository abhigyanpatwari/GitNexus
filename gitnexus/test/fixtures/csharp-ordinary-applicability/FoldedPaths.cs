namespace PathDispatch;
public sealed class Check<T> { public string Put(T value) => typeof(T).Name; }
public class Container<A> { public Check<A> Value { get; } = new(); }
public class Holder { public Check<int> Target { get; } = new(); }
public class Derived : Holder { }
public class Calls {
    public string Open<U>(Container<U> other, U x) => other.Value.Put(x);
    public string Closed(Container<int> other) => other.Value.Put(1);
    public string Inherited(Derived other) => other.Target.Put(2);
    public Holder Holder() => new();
    public Check<int> Factory() => new();
    public Check<int> Select(int value) => new();
    public string Argument() => this.Select(3).Put(3);
    public string Method() => this.Factory().Put(3);
    public string Mixed() => this.Holder().Target.Put(4);
}
