namespace Elsewhere {
    class nint { }
    class nuint { }
}
namespace Separate {
    using nint = System.String;
    class Generic<nuint> { }
    class AliasReceiver {
        public string Alias(nint value) => "alias:string";
    }
    class Origin {
        public class nuint {
            public static implicit operator nuint(string value) => new nuint();
        }
    }
    class Derived : Origin {
        public string Nested(nuint value) => "inherited:nuint";
    }
    static class More {
        public static string Alias(this AliasReceiver s, string value) => "extension:string";
        public static string Nested(this Derived d, string value) => "extension:string";
        public static string cAlias(AliasReceiver s) => s.Alias("x");
        public static string cInherited(Derived d) => d.Nested("x");
    }
}
