public class Model {
    public int Hit(int value) => 1;
    public int Hit(string value) => 2;
}
public class Item {
    public int Hit(int value) => 3;
}
public class Box<T> {
    public T Value { get; }
    public T Read() => Value;
    public T Field;
}
public class Result {
    public Model Child { get; }
}
public class T { public int Hit(int value) => 4; }
public class Calls {
    public int Property(Box<Model> box) => box.Value.Hit(1);
    public int Method(Box<Model> box) => box.Read().Hit("text");
    public int Field(Box<Item> box) => box.Field.Hit(1);
    public int Deep(Box<Box<Model>> box) => box.Value.Value.Hit(4);
    public int Twice(Box<Box<Model>> box) => box.Read().Read().Hit("value");
    public int Chained(Box<Result> source) => source.Value.Child.Hit(3);
    public int Unknown<U>(Box<U> source) => source.Value.Hit(3);
    public int Direct(Model m) => m.Hit(1);
}
