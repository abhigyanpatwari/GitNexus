public class Box<T> {
    public int Put(T value) => 1;
    public int Put(object value) => 2;
}
public class Holder {
    public Box<int> Child;
    public Box<int> Prop { get; set; }
    public static Box<int> StaticChild;
    private Box<int> Hidden;
    public int Inside() => this.Hidden.Put(1);
}
public class Use {
    public int Field(Holder holder) => holder.Child.Put(1);
    public int Property(Holder holder) => holder.Prop.Put(1);
    public int Other(Holder holder) => holder.Child.Put("hi");
    public int Static() => Holder.StaticChild.Put(1);
    public int Hidden(Holder holder) => holder.Hidden.Put(1);
}
