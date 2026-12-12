namespace Copies;
public sealed class Destination { }
public sealed class Convertible {
    public static implicit operator System.Array(Convertible input) => new byte[1];
}
public static class CopyExtensions {
    public static string CopyTo(this byte[] xs, object array, int index) => "extension";
}
public static class CopyCalls {
    public static string ToObject(byte[] xs, object dest) => xs.CopyTo(dest, 0);
    public static string ToUnrelated(byte[] xs, Destination dest) => xs.CopyTo(index: 0, array: dest);
    public static void ToArray(byte[] xs, System.Array dest) => xs.CopyTo(dest, 0);
    public static void ToConvertible(byte[] xs, Convertible dest) => xs.CopyTo(dest, 0);
}
