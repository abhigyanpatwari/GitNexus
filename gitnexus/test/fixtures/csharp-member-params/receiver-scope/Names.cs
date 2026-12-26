namespace Named {
    public class dynamic { public string Read() => "named"; }
    public class T { public string Read() => "class"; }
    public static class Concrete {
        public static string NamedDynamic(dynamic value) => value.Read();
        public static string NamedType(T value) => value.Read();
    }
}
namespace Dispatch {
    public interface IReader { string Read(); }
    public static class Calls {
        public static string LateBound(dynamic value) => value.Read();
        public static string Open<T>(T value) where T : IReader => value.Read();
    }
}
