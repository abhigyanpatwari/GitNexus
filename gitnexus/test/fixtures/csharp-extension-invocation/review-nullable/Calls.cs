#nullable enable
namespace NullableCalls;
public static class Calls {
    public static string Record(Ticket t) => t.Read(null);
    public static string RecordClass(Ticket t) => t.Print(null);
    public static string NullableStruct(Ticket t) => t.Maybe(null);
    public static string Reference(Ticket t, Label value) => t.Box(value);
    public static string Interface(Ticket t, ILabel value) => t.Box(value);
    public static string Boxed(Ticket t, Count value) => t.Box(value);
    public static string Root(Ticket t, object value) => t.Box(value);
    public static string Null(Ticket t) => t.Box(null);
    public static string NullableReference(Ticket t, Label? value) => t.Box(value);
    public static string NullableInt(Ticket t, int? value) => t.Box(value);
    public static string NullableValue(Ticket t, Count? value) => t.Box(value);
    // Roslyn picks Pick(Label) here; the Label? spelling is not proven for it, so no edge is recorded.
    public static string Narrower(Ticket t, Label? value) => t.Pick(value!);
    public static void Main() {
        var t = new Ticket(); var v = new Label();
        System.Console.WriteLine(string.Join(" ", Record(t), RecordClass(t), NullableStruct(t), Reference(t, v), Interface(t, v), Boxed(t, new Count()), Root(t, v), Null(t), NullableReference(t, v), NullableValue(t, null), Narrower(t, v)));
    }
}
