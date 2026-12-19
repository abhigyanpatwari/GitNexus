namespace Outer {
    namespace Nested {
        using Model;
        public static class NestedExtensions {
            public static string NestedMark(this Ticket x) => "nested";
        }
    }
}
