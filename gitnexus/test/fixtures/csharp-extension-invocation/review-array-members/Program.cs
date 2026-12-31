using System;
using nint = IndexFromClass;
public class IndexFromClass {
    public static implicit operator int(IndexFromClass value) => 1;
}
public struct Value { }
public record struct Meter(int Count);
public class Service {
    public void Empty() { }
    public string F(int i) => "int";
    public string F(long i) => "long";
    public string Pick(byte small) => "byte";
    public string Swap(byte small, int large) => "instance";
}
public static class Extensions {
    public static string F(this Service s, int i) => "extension";
    public static int GetLength(this int[] a, int dimension) => -1;
    public static int GetValue(this int[] a, object index) => -2;
    public static string Pick(this Service s, int small) => "int";
    public static string Swap(this Service s, int large, int small) => "extension";
    public static string ToString(this int[] a) => "extension";
    public static string ToString(this int[] a, int x) => "other";
    public static string Equals(this int[] a, int x) => "extension";
    public static string Kind(this System.Array a) => "array";
    public static string BaseArray(this Array a) => "array";
    public static string Maybe(this Service s, Value? v) => "nullable";
    public static string Distance(this Service s, Meter? v) => "record";
    public static string Wide(this Service s, ulong x) => x.ToString();
}
public static class Fallback {
    public static string Kind(this object a) => "object";
}
public class Review {
    public void Zero(Service r) => r.Empty();
    public string Overloaded(Service r) => r.F(1);
    public int Dimension(int[] a) => a.GetLength(0);
    public int NativeShadow(int[] a, nint key) => a.GetLength(key);
    public int ConvertedIndex(int[] a, IndexFromClass key) => a.GetLength(key);
    public object QualifiedIndices(int[] a, System.Int32[] indices) => a.GetValue(indices);
    public object GlobalIndices(int[] a, global::System.Int64[] indices) => a.GetValue(indices);
    public string Named(Service r) => r.Pick(small: 1000);
    public string Small(Service r) => r.Pick(small: 1);
    public string Reordered(Service r) => r.Swap(large: 1000, small: 1);
    public string TooLarge(Service r) => r.Swap(large: 1, small: 1000);
    public string Show(int[] a) => a.ToString();
    public string ShowOther(int[] a) => a.ToString(1);
    public bool Equal(int[] a) => a.Equals(1);
    public string Vector(int[] a) => a.Kind();
    public string Matrix(int[,] a) => a.Kind();
    public string Imported(string[] a) => a.BaseArray();
    public string Nullable(Service r) => r.Maybe(null);
    public string NullableRecord(Service r) => r.Distance(null);
    public string PositiveLong(Service r) => r.Wide(1L);
}
