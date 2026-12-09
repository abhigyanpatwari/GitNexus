namespace OpenDispatch;

public sealed class Check<T> {
    public string Put(T item) => typeof(T).Name;
}

public sealed class RefOnly<T> where T : class {
    public string Put(T value) => typeof(T).Name;
}
public sealed class ValueOnly<T> where T : struct {
    public string Put(T value) => typeof(T).Name;
}

public class Calls<T> {
    private readonly Check<T> target = new();

    public string Method<U>(Check<U> other, U value) => other.Put(value);
    public string Named<U>(Check<U> other, U value) => other.Put(item: value);
    public string FromClass(T value) => this.target.Put(value);
    public string Default<U>(Check<U> other) => other.Put(default);
    public string Shadow<T>(Check<T> other, T value) => other.Put(value);
    public string WithClass<U>(Check<U> other, U value) where U : class => other.Put(value);
    public string WithStruct<U>(Check<U> other, U value) where U : struct => other.Put(value);
    public string ConstrainedRef<U>(RefOnly<U> other, U value) where U : class => other.Put(value);
    public string ConstrainedValue<U>(ValueOnly<U> other, U value) where U : struct => other.Put(value);
    public string NullReference<U>(Check<U> other) where U : class => other.Put(null);
}
