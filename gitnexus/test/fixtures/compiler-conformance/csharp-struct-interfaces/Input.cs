using System;
using static Factory;
using Order = System.IComparable<Number>;

public interface IRanked : IComparable {}
public partial struct Number : IRanked, Order
{
    public int CompareTo(object other) => 0;
    public int CompareTo(Number other) => 0;
}
public partial struct Number : System.IEquatable<Number>
{
    public bool Equals(Number other) => true;
}

public struct Token : IEquatable<int>
{
    public bool Equals(int value) => true;
}

public static class Factory
{
    public class Comparable
    {
        public Comparable(object value) {}
        public Comparable(IComparable value) {}
    }
    public class Ordered
    {
        public Ordered(IComparable<Number> value) {}
        public Ordered(object value) {}
    }
    public class Equal
    {
        public Equal(object value) {}
        public Equal(IEquatable<Number> value) {}
    }
    public class Exact
    {
        public Exact(IEquatable<int> value) {}
    }
}

public class Calls
{
    public Comparable ViaBase(Number n) => new Comparable(n);
    public Comparable Maybe(Number? n) => new Comparable(n);
    public Ordered ViaAlias(Number n) => new Ordered(n);
    public Equal ByValue(Number n) => new Equal(n);
    public Equal Nullable(Number? n) => new Equal(n);
    public Exact Direct(Token token) => new Exact(token);
    public Exact Other(Number n) => new Exact(n);
}
