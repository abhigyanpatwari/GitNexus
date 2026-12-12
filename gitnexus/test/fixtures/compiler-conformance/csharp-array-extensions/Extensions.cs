using System;
using System.Collections;
public class Item {}
public enum Flag { One }
public class FloatIndex {
    public static implicit operator float(FloatIndex value) => 0;
}
public static class Visits {
    public static int Visit(this Item[] values) => 1;
    public static int Visit(this int[] values) => 2;
    public static int Collect(this ICollection values) => 3;
    public static int GetLength(this int[] values, object dimension) => 4;
    public static int GetLongLength(this int[] values, object dimension) => 5;
    public static int GetValue(this int[] values, object index) => 6;
    public static int GetLowerBound(this int[] values, System.Object dimension) => 7;
    public static int GetUpperBound(this int[] values, System.Enum dimension) => 8;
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
    int QualifiedObject(int[] a, object x) => a.GetLowerBound(x);
    int EnumBase(int[] a, Enum x) => a.GetUpperBound(x);
    int ArrayBase(int[] a, System.Array x) => a.GetValue(x);
    int ExceptionIndex(int[] a, Exception x) => a.GetValue(x);
    int NativeIndex(int[] a, nint x) => a.GetLength(x);
    int NativeUnsigned(int[] a, System.UIntPtr x) => a.GetLength(x);
    int UserIndex(int[] a, FloatIndex x) => a.GetLength(x);
    int Value(int[] a, object x) => a.GetValue(x);
}
