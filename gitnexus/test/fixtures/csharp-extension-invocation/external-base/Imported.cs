using Foo;
namespace Metadata {
    public class Derived : Object { }
    public static class Extensions { public static string Pick(this Derived d) => "extension"; }
    public class Calls { public static string ExternalObject(Derived d) => d.Pick(); }
}
