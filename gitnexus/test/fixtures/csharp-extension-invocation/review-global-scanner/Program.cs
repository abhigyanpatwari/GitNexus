global using Models;
global using static Imports.Real;

namespace Models {
    public sealed class Ticket {}
}
namespace Imports {
    public static class Real {
        public static string Mark(this Models.Ticket _) => "real";
    }
}
namespace Quoted {
    public static class Text {
        public static string Message() => $@"{ "/*" }
global using static Hidden.Fake;
";
    }
}
namespace Hidden {
    public static class Fake {
        public static string Secret(this Models.Ticket _) => "hidden";
    }
}
namespace After {
    class Program {
        public static string Visible(Ticket ticket) => ticket.Mark();
        static void Main() => System.Console.WriteLine(Visible(new Ticket()));
    }
}
