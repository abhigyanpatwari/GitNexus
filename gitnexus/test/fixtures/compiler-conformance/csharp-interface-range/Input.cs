public class Item { public int Hit() => 1; }
public class Result { public int Hit() => 2; }
public interface IWindow {
    int Length { get; }
    Item this[int index] { get; }
    Result Slice(int start, int length);
}
public interface IExplicit {
    public int Length { get; }
    public Item this[int index] { get; }
    public Result Slice(int start, int length);
}
public interface ICount {
    int Count { get; }
    Item this[int index] { get; }
    Result Slice(int start, int length);
}
public class Calls {
    public int ByCount(ICount w) => w[1..].Hit();
    public int Tail(IWindow w) => w[1..].Hit();
    public int Closed(IWindow w) => w[0..2].Hit();
    public int Explicit(IExplicit w) => w[1..].Hit();
    public int Scalar(IWindow w) => w[0].Hit();
}
