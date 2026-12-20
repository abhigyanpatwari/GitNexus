#nullable enable
public class Source {
    public const string Name = "cs";
    public const int Limit = 1;
    public static readonly int Current = 1;
    public string Word(params string[] values) => "word";
    public string Optional(int first = 0, params string[] tail) => "optional";
    public string Nullable(params string[]? values) => "nullable";
    public string Numbers(params int[]? values) => "numbers";
    public string Jagged(params string[][] values) => "jagged";
    public string Objects(params object[] values) => "objects";
    public string SpanItems(params System.ReadOnlySpan<int> values) => "span";
}
public interface ISource {
    string Read(params string[]? args);
}
public class Calls {
    public static string Choose(string value) => "string";
    public static string Choose(object value) => "object";
    public static string Number(byte value) => "byte";
    public static string Number(double value) => "double";
    public static string Many(params int[]? values) => "params";
    public static string Many(object a, object b) => "objects";
    public static string Tail(params int?[]? values) => "lifted";
    public static string Tail(object a, object b) => "boxed";
    public static string ConstantName() => Choose(Source.Name);
    public static string ConstantInt() => Number(Source.Limit);
    public static string ReadonlyInt() => Number(Source.Current);
    public static string NoArgs(Source s) => Choose(s.Word());
    public static string One(Source s) => Choose(s.Word("x"));
    public static string Expanded(Source s, string y) => Choose(s.Word("x", y));
    public static string Normal(Source s, string[] a) => Choose(s.Word(a));
    public static string OmittedPrefix(Source s) => Choose(s.Optional());
    public static string OptionalPrefix(Source s) => Choose(s.Optional(1, "x", "y"));
    public static string NestedNullable(Source s) => Choose(s.Nullable("x"));
    public static string NestedNull(Source s) => Choose(s.Nullable(null));
    public static string NestedNumbers(Source s, int[] a) => Choose(s.Numbers(a));
    public static string NullableNumbers() => Many(1, 2);
    public static string NullableNormal(int[] a) => Many(a);
    public static string NullableZero() => Many();
    public static string LiftedNumbers() => Tail(1, 2);
    public static string Interface(ISource s) => Choose(s.Read("x", "y"));
    public static string Dynamic(dynamic s) => Choose(s.Read("x"));
    public static string Constrained<T>(T s) where T : ISource => Choose(s.Read("x"));
    public static string Span(Source s) => Choose(s.SpanItems(1, 2));
    public static string NestedJagged(Source s, string[] a) => Choose(s.Jagged(a));
    public static string BoxedArray(Source s, int[] a) => Choose(s.Objects(a));
    public static string Object(Source s, object o) => Choose(s.Objects(o, 1));
}
