public class Ticket { }
public struct Stamp { }
public static class StoreExtensions {
    public static string Wide(this Ticket x, ulong value) => "wide";
    public static string Passing(this Ticket x, ref int v) => "ref";
    public static string Passing(this Ticket x, int v) => "value";
    public static string Write(this Ticket x, out int v) { v = 7; return "out"; }
    public static string Read(this Ticket x, in int v) => "in";
    public static string Step(this ref Stamp s) => "ref-this";
}
