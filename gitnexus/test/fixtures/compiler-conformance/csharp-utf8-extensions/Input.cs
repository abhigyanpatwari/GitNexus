using Extra;
using System;
public class Order { public int Pick(string text) => 0; }
public class Frame { public int Pick(ReadOnlySpan<byte> bytes) => 1; }
namespace Extra {
    public static class Ext {
        public static int Pick(this Order order, ReadOnlySpan<byte> bytes) => 2;
        public static int Pick(this Order order, string text) => 3;
        public static int Pick(this Frame frame, ReadOnlySpan<byte> bytes) => 4;
    }
}
public class Use {
    public int Extension(Order order) => order.Pick("s"u8);
    public int Text(Order order) => order.Pick("s");
    public int Instance(Frame frame) => frame.Pick("s"u8);
}
