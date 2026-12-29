using Extra;
public class Order { }
namespace Extra {
    public static class Extensions {
        public static int Pick(this Order order, string[] x) => 0;
        public static int Pick(this Order order, object[] x) => 1;
    }
}
public class Use {
    public int Jagged(Order order, string[][] data) => order.Pick(data);
    public int Flat(Order order, string[] data) => order.Pick(data);
}
