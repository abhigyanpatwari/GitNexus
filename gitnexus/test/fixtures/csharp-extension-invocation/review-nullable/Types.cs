#nullable enable
namespace NullableCalls;
public class Ticket { }
public record Receipt;
public record class Invoice;
public record struct Count(int Value);
public ref struct Window { }
public interface ILabel { }
public class Label : ILabel { }
public static class Methods {
    public static string Read(this Ticket t, Receipt value) => "record";
    public static string Print(this Ticket t, Invoice value) => "record-class";
    public static string Value(this Ticket t, Count value) => "record-struct";
    public static string Maybe(this Ticket t, Count? value) => "nullable-struct";
    public static string Box(this Ticket t, object? value) => "object";
    public static string Pick(this Ticket t, object? value) => "object";
    public static string Pick(this Ticket t, Label value) => "label";
}
