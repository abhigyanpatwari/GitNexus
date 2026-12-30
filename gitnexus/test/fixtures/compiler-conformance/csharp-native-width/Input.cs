public enum Kind { Zero }
public class Number {
    public Number(Kind k) {}
    public Number(object o) {}
}
public class Calls {
    public Number Signed() => new Number((long)unchecked((nint)4294967296L));
    public Number Unsigned() => new Number((ulong)unchecked((nuint)4294967296UL));
    public Number Small() => new Number((long)unchecked((nint)0));
}
