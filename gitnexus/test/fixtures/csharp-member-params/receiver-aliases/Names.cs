namespace Named {
    public class dynamic { public string Read() => "named"; }
    public class T { public string Read() => "class"; }
    public static class Concrete { public static string Unaliased(T value) => value.Read(); }
}
namespace Imported {
    using dynamic = Named.T;
    using T = Named.dynamic;
    using Alias = Named.T;
    public static class Calls {
        public static string DynamicAlias(dynamic value) => value.Read();
        public static string EscapedAlias(@dynamic value) => value.Read();
        public static string OtherAlias(T value) => value.Read();
        public static string PlainAlias(Alias value) => value.Read();
        public static string Qualified(Named.dynamic value) => value.Read();
    }
}
namespace Adjacent {
    using T = Named.T;
    public static class Nearby { public static string Neighbor(T value) => value.Read(); }
}
