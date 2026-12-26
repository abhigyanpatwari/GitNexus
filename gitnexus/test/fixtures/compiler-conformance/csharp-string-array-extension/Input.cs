class Box { }
static class Ext
{
    public static int Read(this Box box, System.IComparable[] values) => 1;
    public static int Read(this Box box, int[] values) => 2;
}
class User
{
    public int Use(Box box, string[] values) => box.Read(values);
}
