#nullable enable
public class Ticket {}
public static class Extensions {
    public static string Spread(this Ticket t, params int[]? values) => "params";
    public static string Spread(this Ticket t, object a, object b) => "objects";
}
public class Client {
    public static string Expanded(Ticket t) => t.Spread(1, 2);
    public static string Normal(Ticket t, int[] v) => t.Spread(v);
    public static string NamedScalar(Ticket t) => t.Spread(values: 1);
    public static string NamedArray(Ticket t, int[] v) => t.Spread(values: v);
    public static string Zero(Ticket t) => t.Spread();
}
