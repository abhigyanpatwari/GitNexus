public enum Choice { First }
public static class EnumCalls {
    public static string Pick(Choice value) => "enum";
    public static string Invalid() { const int value = 1U; return Pick(value); }
}
