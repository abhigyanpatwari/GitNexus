namespace Left { public class Widget<T> {} }
namespace Right { public class Widget<T> {} }

public class Reader
{
    public int Take(ref readonly Left.Widget<int> value) => 1;
    public int Take(ref readonly Right.Widget<int> value) => 2;
    public int First(Left.Widget<int> x) => Take(in x);
    public int Second(Right.Widget<int> x) => Take(in x);
}

public class Calls
{
    public int First(Reader reader, Left.Widget<int> x) => reader.Take(in x);
    public int Second(Reader reader, Right.Widget<int> x) => reader.Take(ref x);
}
