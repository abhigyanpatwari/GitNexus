#nullable enable
public ref struct Window { }
public interface ITag { }
public class Base { }
public class Derived : Base, ITag { }
public class Receiver {
    public static string Any(object value) => "object";
    public static string Inferred<T>(T value) => "generic";
    public static string Reference<T>(T value) where T : class => "class";
    public static string Structure<T>(T value) where T : struct => "struct";
    public static string BaseOnly(Base value) => "base";
    public static string Tag(ITag value) => "interface";
    public string Select(string value) => "string";
    public string Select(int a, int b) => "two";
    public string Numbers(params long[]? values) => "long-params";
    public string Numbers(object left, object right) => "objects";
    public string Consume(params string[]? values) => "params";
    public string Required(int head, params string[] tail) => "required";
}
public enum Choice { First }
public partial class PartialCalls {
    private string Across(int value) => "across";
}

public struct EmptyValue { }
public class ReviewCalls {
    public const int Folded = 1 + 2;
    public const long Widened = 4 + 5;
    public static string Narrow(byte value) => "byte";
    public static string LongOnly(long value) => "long";
    public static string Covariant(Base[] values) => "base";
    public static string ExceptionOnly(global::System.Exception value) => "exception";
    public string InstanceValue() => "self";
}

public class Initialised { static Initialised() {} }
public class ReviewGeneric<T> where T : class? {
    public string Label() => "reference";
}
public static class ReviewArguments {
    public const int MinimumInt = -2_147_483_648;
    public const long MinimumLong = -9_223_372_036_854_775_808L;
    public static string TakeInt(int value) => "int";
    public static string TakeLong(long value) => "long";
    public static string Named(uint a, int b) => "pair";
}

public class ReviewBase { public int Number => 7; }
public class ReviewChild : ReviewBase {}
public class ReviewHides : ReviewBase { public new string Number => "hidden"; }
public class ReviewEnumValue { public string First => "value"; }
public static class ReviewPicks {
    public static string Pick(int n) => "int";
    public static string Pick(string n) => "string";
    public static string Shade(Choice c) => "enum";
    public static string Shade(string c) => "string";
}

public interface IProtectedSource { protected string ProtectedMember() => "interface"; }
public interface IProtectedChild : IProtectedSource {
    public static string LegalProtected(IProtectedChild self) => self.ProtectedMember();
}
