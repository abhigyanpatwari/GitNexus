public enum Choice { First }
public static class EnumCalls {
    public static string Pick(Choice value) => "enum";
    public static string Valid() { const int zero = 0; return Pick(zero); }
    public static void Main() => System.Console.WriteLine(Valid());
}
