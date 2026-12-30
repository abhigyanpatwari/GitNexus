public delegate void Callback();
public class R {
    public string Narrow(sbyte value) => "ordinary";
    public string Pack(params int[] xs) => "instance";
    public string Only(int[] xs) => "array";
}
public static class Ext {
    public static string Pack(this R receiver, object xs) => "extension";
    public static string Only(this R receiver, object xs) => "only-extension";
    public static string Narrow(this R receiver, object value) => "extension";
    public static string Select(this R receiver, int first, string second) => "labeled";
    public static string Select(this R receiver, string first, int second) => "swapped";
    public static string Take(this R receiver, Callback value) => "delegate";
    public static string Boxed(this R receiver, object value) => "boxed";
}
public class Calls {
    public static string NamedText(R r) => r.Pack(xs: "text");
    public static string NamedElement(R r) => r.Pack(xs: 3);
    public static string NamedNull(R r) => r.Pack(xs: null);
    public static string NamedArray(R r) => r.Pack(xs: new int[] { 1, 2 });
    public static string ScalarForArray(R r) => r.Only(xs: 3);
    public static string NullForArray(R r) => r.Only(xs: null);
    public static string FromNamed(R r) => r.Select(second: "text", first: 3);
    public static string FromNull(R r) => r.Take(null);
    public static string FromDelegate(R r, Callback value) => r.Boxed(value);
    public static string FromVariable(R r, int value) => r.Narrow(value);
    public static string FromLocal(R r) { int value = 1; return r.Narrow(value); }
    public static string FromConstant(R r) { const int value = 1; return r.Narrow(value); }
}

namespace Consumer {
    using static Shop.Extensions.StaticExtensions;
    public class StaticCalls {
        public static int FromFileScoped(R r) => r.Visible(3, 5);
    }
}
namespace Unimported {
    public static class OtherExtensions {
        public static int Visible(this R receiver, params int[] values) => -1;
    }
}
