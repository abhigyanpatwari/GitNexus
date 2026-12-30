using System;
public interface IOrder { int Pick(string text); }
public static class Extra {
    public static int Pick(this IOrder order, ReadOnlySpan<byte> bytes) => 1;
}
public class Use { public int Call(IOrder order) => order.Pick("s"u8); }
