namespace Model { public class Ticket { } }

namespace StaticImports {
    using Model;
    public static class Yes {
        public static string Visible(this Ticket x) => "yes";
        public static string Choice(this Ticket x, string text) => "static-string";
        public static string Tie(this Ticket x) => "static-tie";
        public static string Ordinary(Ticket x) => "ordinary";
    }
    public static class Sibling {
        public static string Hidden(this Ticket x) => "hidden";
    }
}
namespace Imported {
    using Model;
    public static class More {
        public static string Choice(this Ticket x, int n) => "namespace-int";
        public static string Tie(this Ticket x) => "namespace-tie";
    }
}
