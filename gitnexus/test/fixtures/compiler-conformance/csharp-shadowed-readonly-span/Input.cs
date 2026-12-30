public class ReadOnlySpan<T> {}
public class Order { }
public static class Extra {
    public static int Pick(this Order order, ReadOnlySpan<byte> bytes) => 1;
}
public class Use { public int Call(Order order) => order.Pick("s"u8); }
