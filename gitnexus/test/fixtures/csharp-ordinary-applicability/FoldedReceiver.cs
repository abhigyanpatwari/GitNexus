namespace FieldDispatch;

public sealed class Check<T> {
    public string Put(T item) => typeof(T).Name;
}
public sealed class Holder {
    public Check<int> Target { get; } = new();
    public Check<int> Hidden { private get; set; } = new();
    public static Check<int> StaticTarget { get; } = new();
}
public sealed class Envelope {
    public Holder Inner { get; } = new();
}
public sealed class Calls {
    private readonly Holder holder = new();
    public string Shadow(Holder Holder) => Holder.StaticTarget.Put(1);
    public string Qualified() => Holder.StaticTarget.Put(1);
    public string Self() => this.holder.Target.Put(1);
    public string Parameter(Holder other) => other.Target.Put(1);
    public string Deep(Envelope outer) => outer.Inner.Target.Put(1);
}
