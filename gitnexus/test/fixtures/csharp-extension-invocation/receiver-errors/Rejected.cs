public class Item { }

public static class Extensions
{
    public static int Count(this Item[] values) => values.Length;
    public static int Widen(this long value) => (int)value;
}

public static class Calls
{
    public static int CountScalar(Item x) => x.Count();
    public static int NoWidening(int x) => x.Widen();
}
