using System.Collections;
public class Item {}
public enum Flag { One }
public static class Visits {
    public static int Visit(this Item[] values) => 1;
    public static int Visit(this int[] values) => 2;
    public static int Collect(this ICollection values) => 3;
    public static int GetLength(this int[] values, object dimension) => 4;
    public static int GetLongLength(this int[] values, object dimension) => 5;
    public static int GetValue(this int[] values, object index) => 6;
}
class Caller {
    int SelectItems(Item[] a) => a.Visit();
    int SelectNumbers(int[] a) => a.Visit();
    int Matrix(int[,] values) => values.Collect();
    int Vector(string[] values) => values.Collect();
    int Dimension(int[] a, object x) => a.GetLength(x);
    int DimensionLong(int[] a, object x) => a.GetLongLength(x);
    int Nullable(int[] a, int? x) => a.GetLength(x);
    int Objects(int[] a, object[] x) => a.GetLength(x);
    int Qualified(int[] a, System.Object x) => a.GetLength(x);
    int EnumDimension(int[] a, Flag x) => a.GetLength(x);
    int ItemDimension(int[] a, Item x) => a.GetLength(x);
    int Value(int[] a, object x) => a.GetValue(x);
}
