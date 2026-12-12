namespace Before {
    public class Ticket { }
    public static class Text {
        static string F(string value) => value;
        public static string Single() => $"""{F("""/*""")}""";
        public static string Double() => $$"""{{F("""/*""")}} {{{F("/*")}}} { not a hole""";
        public static string Multiline() => $$"""
            {{F("""
                /*
                """)}}
            namespace Fake;
            """;
    }
}
namespace Extensions {
    public static class Tools { public static string Hit(this Before.Ticket item) => "hit"; }
}
namespace After {
    using static Extensions.Tools;
    public static class Program {
        public static string Call(Before.Ticket item) => item.Hit();
        public static void Main() => System.Console.WriteLine(Call(new Before.Ticket()) + Before.Text.Single() + Before.Text.Double() + Before.Text.Multiline());
    }
}
