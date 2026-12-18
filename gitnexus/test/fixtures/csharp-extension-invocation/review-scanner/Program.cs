namespace Before {
    public class Ticket { }
    public static class Text {
        static string F(string value) => value;
        public static string DollarFirst() => $@"{F("/*")}";
        public static string AtFirst() => @$"literal {{ {F("/*")} }}";
        public static string Nested() => $@"{F($"{F("/*")}")}";
        public static string Multiline() => $@"quoted ""text"" {F(
            /* a comment inside the hole */ "/*")}
namespace Fake;
";
    }
}
namespace Extensions {
    public static class Tools { public static string Hit(this Before.Ticket item) => "hit"; }
}
namespace After {
    using static Extensions.Tools;
    public static class Program {
        public static string Call(Before.Ticket item) => item.Hit();
        public static void Main() => System.Console.WriteLine(Call(new Before.Ticket()) + " " + Before.Text.DollarFirst() + " " + Before.Text.AtFirst() + " " + Before.Text.Nested());
    }
}
