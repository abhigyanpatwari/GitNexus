using Root = System.Object;
public struct Stamp {}
public enum Level { Low }
public class ReadOnlyStore<T> {
    public int Pick(in T value) => 2;
}
public sealed class Store<T> {
    public int Pick(T value) => 1;
}
public class Holder<T> {
    public Store<T> Items;
    public Store<T> Property { get; init; }
}
public class Use {
    public int Lift(Store<Stamp?> store, Stamp x) => store.Pick(x);
    public int EnumLift(Store<Level?> store, Level x) => store.Pick(x);
    public int Generic<T>(Store<T?> store, T x) where T : struct => store.Pick(x);
    public int NoUnwrap(Store<Stamp> store, Stamp? x) => store.Pick(x);
    public int WrongValue(Store<Stamp?> store, Level x) => store.Pick(x);
    public int ImplicitIn(ReadOnlyStore<Stamp?> store, Stamp x) => store.Pick(x);
    public int ExplicitIn(ReadOnlyStore<Stamp?> store, Stamp x) => store.Pick(in x);
    public int ExactIn(ReadOnlyStore<Stamp?> store, Stamp? x) => store.Pick(in x);
    public int Boxed(Store<object> store, int x) => store.Pick(x);
    public int Qualified(Store<System.Object> store, int x) => store.Pick(x);
    public int Nullable(Store<object?> store, int? x) => store.Pick(x);
    public int Aliased(Store<Root> store, int x) => store.Pick(x);
    public int Rejected(Store<System.Int32> store, object x) => store.Pick(x);
    public int Field(Holder<int> box) => box.Items.Pick(1);
    public int Prop(Holder<int> box) => box.Property.Pick(1);
    public int Other(Holder<int> box) => box.Items.Pick("x");
}
