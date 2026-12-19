namespace Copies;
public sealed class Destination { }
public sealed class Convertible {
    public static implicit operator System.Array(Convertible input) => new byte[1];
}
public static class CopyExtensions {
    public static string CopyTo(this byte[] xs, object array, int index) => "extension";
}
public static class LongCopies {
    // Make the fixture fail to compile if the extension wins over System.Array.CopyTo(Array, long).
    [System.Obsolete("The instance method must win", true)]
    public static void CopyTo(this long[] xs, long[] array, long index) => throw new System.InvalidOperationException();
}
public static class CopyCalls {
    public static string ToObject(byte[] xs, object dest) => xs.CopyTo(dest, 0);
    public static string ToUnrelated(byte[] xs, Destination dest) => xs.CopyTo(index: 0, array: dest);
    public static void ToArray(byte[] xs, System.Array dest) => xs.CopyTo(dest, 0);
    public static void ToLong(long[] xs, long[] dest, long index) => xs.CopyTo(dest, index);
    public static void ToConvertible(byte[] xs, Convertible dest) => xs.CopyTo(dest, 0);
}
