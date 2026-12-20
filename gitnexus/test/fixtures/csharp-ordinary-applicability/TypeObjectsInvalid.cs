using System;
namespace Foreign { public class Type { } }
namespace Cases {
    using Type = Foreign.Type;
    public class Open<T> { }
    public static class Invalid {
        public static string SourceType(Type value) => "source";
        public static string Runtime(global::System.Type value) => "runtime";
        public static string FileOnly() => Runtime(typeof(SecretType));
        public static string Shadow() => SourceType(typeof(int));
        public static string Missing() => Runtime(typeof(MissingType));
        public static string BareGeneric() => Runtime(typeof(Open));
        public static string Late() => Runtime(typeof(dynamic));
        public static string NullableReference() => Runtime(typeof(string?));
    }
}
