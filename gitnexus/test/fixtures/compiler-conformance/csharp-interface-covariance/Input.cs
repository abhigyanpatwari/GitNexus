class Box { }
static class Extensions
{
    public static int Read(this Box box, System.IComparable[] values) => 1;
    public static int Read(this Box box, object[] values) => 2;
    public static int Compare(this Box box, System.IComparable<string>[] values) => 1;
    public static int Equal(this Box box, System.IEquatable<string>[] values) => 1;
    public static int Visit(this Box box, System.Collections.Generic.IEnumerable<char>[] values) => 1;
}
class User
{
    public int Pick(Box box, string[] values) => box.Read(values);
    public int Use(Box box, string[] values) =>
        box.Compare(values) + box.Equal(values) + box.Visit(values);
}
