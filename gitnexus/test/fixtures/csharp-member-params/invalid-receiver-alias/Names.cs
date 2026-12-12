namespace Named { public class T { public string Read() => "class"; } }
namespace Numeric {
    using T = int;
    public static class Calls { public static string Wrong(T value) => value.Read(); }
}
