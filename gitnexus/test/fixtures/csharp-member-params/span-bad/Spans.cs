public class Buffer {
    public string Numbers(params System.ReadOnlySpan<int> values) => "readonly";
}
public class Rejected {
    static string Select(string word) => "string";
    static string Select(object other) => "object";
    public static string Text(Buffer b) => Select(b.Numbers("x"));
}
namespace Fake { public class ReadOnlySpan<T> : global::System.Collections.Generic.List<string> {} }
namespace Lookalike {
    using System = Fake;
    public class FakeBuffer {
        public string Numbers(params System.ReadOnlySpan<int> values) => "strings";
        public static string Select(string word) => "string";
        public static string Select(object other) => "object";
        public string WrongElement() => Select(Numbers(1));
    }
}
