namespace OpenDispatch;

public class Rejected<T> {
    private readonly Check<T> target = new();

    public string Different<U, V>(Check<U> other, V value) => other.Put(value);
    public string Shadow<T>(T value) => this.target.Put(value);
    public string Name<U>(Check<U> other, U value) => other.Put(missing: value);
    public string Mode<U>(Check<U> other, U value) => other.Put(ref value);
    public string Null<U>(Check<U> other) => other.Put(null);
    public string Number<U>(Check<U> other) => other.Put(1);
    public string Unproven<U>(RefOnly<U> other, U value) => other.Put(value);
    public string NullValue<U>(Check<U> other) where U : struct => other.Put(null);
}
