public class Receiver {
    public string Wide(ulong value) => "instance";
}
public class Invalid {
    public static string Choose(string value) => "string";
    public static string Choose(object value) => "object";
    public static string Variable(Receiver r, int n) => Choose(r.Wide(n));
    public static string VariableLong(Receiver r, long n) => Choose(r.Wide(n));
}
