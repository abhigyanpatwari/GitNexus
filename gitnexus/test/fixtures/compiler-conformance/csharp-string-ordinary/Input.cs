using static Shelf;

public enum Choice { First }
class Viewer
{
    public int Show(System.IComparable[] values) => 1;
    public int Display(string[] values) => Show(values);
    public Pick Cast(string value) => new Pick((System.IComparable)value);
    public Pick Direct(string value) => new Pick(value);
    public Pick Boxed(int value) => new Pick(value);
    public Pick Maybe(int? value) => new Pick(value);
    public Pick Enumeration(Choice value) => new Pick(value);
    public Pick Array(int[] values) => new Pick(values);
    public Numeric Integer(int value) => new Numeric(value);
    public Numeric Boolean(bool value) => new Numeric(value);
}
public class Shelf
{
    public class Pick
    {
        public Pick(System.IComparable value) {}
        public Pick(object value) {}
    }
    public class Numeric
    {
        public Numeric(System.IEquatable<int> value) {}
        public Numeric(object value) {}
    }
}
