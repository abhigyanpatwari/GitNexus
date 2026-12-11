public delegate void Callback();
public class R {
    public string Narrow(sbyte value) => "ordinary";
}
public static class Ext {
    public static string Narrow(this R receiver, object value) => "extension";
    public static string Take(this R receiver, Callback value) => "delegate";
    public static string Boxed(this R receiver, object value) => "boxed";
}
public class Calls {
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
