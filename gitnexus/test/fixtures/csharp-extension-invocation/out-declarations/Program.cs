public class Ticket { }
public static class Ext {
    public static string Writing(this Ticket t, out int value) { value = 1; return "out-int"; }
    public static string Writing(this Ticket t, int value) => "int";
    public static string Mixed(this Ticket t, out string value) { value = ""; return "out-string"; }
    public static string Mixed(this Ticket t, ref int value) => "ref-int";
}
public static class Calls {
    public static string Typed(Ticket t) => t.Writing(out int fresh);
    public static string Inferred(Ticket t) => t.Writing(out var fresh);
    public static string Text(Ticket t) => t.Mixed(out string fresh);
    public static string Wide(Ticket t) => t.Writing(out long fresh);
    public static string WrongMode(Ticket t) => t.Mixed(out int fresh);
    public static void Main() {
        var t = new Ticket();
        System.Console.WriteLine(Typed(t) + Inferred(t) + Text(t));
    }
}
