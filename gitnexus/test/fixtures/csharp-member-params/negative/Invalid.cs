#nullable enable
public class Source {
    public const string Name = "constant";
    public string Word(params string[]? values) => "word";
    public string Prefix(int first, params string[] values) => "word";
}
public class Invalid {
    public static string Choose(string value) => "string";
    public static string Choose(object value) => "object";
    public static string InstanceConst(Source src) => Choose(src.Name);
    public static string Incompatible(Source src) => Choose(src.Word(1));
    public static string MissingPrefix(Source src) => Choose(src.Prefix());
    public static string ArrayType(Source src, int[] a) => Choose(src.Word(a));
}
