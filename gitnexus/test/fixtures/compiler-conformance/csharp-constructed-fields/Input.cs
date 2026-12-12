public sealed class Store<T> {
    public int Pick(T value) => 1;
}
public class Holder<T> {
    public Store<T> Items;
    public Store<T> Property { get; init; }
}
public class Use {
    public int Field(Holder<int> box) => box.Items.Pick(1);
    public int Prop(Holder<int> box) => box.Property.Pick(1);
    public int Other(Holder<int> box) => box.Items.Pick("x");
}
