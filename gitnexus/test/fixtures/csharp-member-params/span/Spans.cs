using System;
public class Buffer {
    public string Numbers(params System.ReadOnlySpan<int> values) => "readonly";
    public string Mutable(params Span<int> values) => "span";
}
public class Pass {
    static string Select(string word) => "string";
    static string Select(object other) => "object";
    public static string Zero(Buffer b) => Select(b.Numbers());
    public static string Expanded(Buffer b) => Select(b.Numbers(1, 2));
    public static string Normal(Buffer b, ReadOnlySpan<int> values) => Select(b.Numbers(values));
    public static string Array(Buffer b, int[] values) => Select(b.Numbers(values));
    public static string Null(Buffer b) => Select(b.Numbers(null));
    public static string Mutable(Buffer b, Span<int> values) => Select(b.Mutable(values));
    public static string SpanReadOnly(Buffer b, Span<int> values) => Select(b.Numbers(values));
    public static string ExpandedMutable(Buffer b) => Select(b.Mutable(1));
}
