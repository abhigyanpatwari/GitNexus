namespace Members {
    public partial class Derived : System.Exception { }
    public partial class Derived { }
    public static class Ext { public static void Tag(this Derived d) => System.Console.WriteLine("Ext.Tag"); }
    public class Calls {
        public static void UnknownBase(Derived d) => d.Tag();
        public static void Main() => UnknownBase(new Derived());
    }
}
