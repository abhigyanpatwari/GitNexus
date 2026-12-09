#nullable enable
public class Ticket {}
public static class Extensions {
    public static string Spread(this Ticket t, params int[]? values) => "params";
}
public class Client {
    public static string Duplicate(Ticket t) => t.Spread(values: 1, values: 2);
    public static string AfterNamed(Ticket t) => t.Spread(values: 1, 2);
    public static string Incompatible(Ticket t, string value) => t.Spread(value);
}
