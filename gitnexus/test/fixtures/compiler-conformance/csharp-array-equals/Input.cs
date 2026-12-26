using System;

public ref struct Buffer { }

public static class Extensions {
    public static bool Equals(this int[] receiver, Span<int> obj) => true;
    public static bool Equals(this int[] receiver, ReadOnlySpan<int> obj) => true;
    public static bool Equals(this int[] receiver, Buffer obj) => true;
    public static bool Equals(this int[] receiver, int obj) => true;
    public static void SetValue(this int[] receiver, Span<int> value, int index) { }
}

public class Calls {
    public bool SpanCall(int[] values, Span<int> x) => values.Equals(x);
    public bool ReadOnly(int[] values, ReadOnlySpan<int> x) => values.Equals(x);
    public bool Custom(int[] values, Buffer x) => values.Equals(x);
    public bool Named(int[] values, Span<int> x) => values.Equals(obj: x);
    public void Set(int[] values, Span<int> x) => values.SetValue(index: 0, value: x);
}
