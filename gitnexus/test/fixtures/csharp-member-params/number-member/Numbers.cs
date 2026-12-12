public class Receiver {
    public string Inner(byte value) => "instance";
}
public static class Extensions {
    public static object Inner(this Receiver self, int value) => "extension";
}
public class Nested {
    public static string Choose(string value) => "string";
    public static string Choose(object value) => "object";
    public static string Literal(Receiver r) => Choose(r.Inner(1));
    public static string Variable(Receiver r, int n) => Choose(r.Inner(n));
    public static string OutOfRange(Receiver r) => Choose(r.Inner(300));
}
