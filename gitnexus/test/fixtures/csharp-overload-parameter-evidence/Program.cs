namespace SlotEvidence;

public static class Program
{
    public static string Pick(short value) => "short";
    public static string Pick(long value) => "long";
    public static string Pair(string label, short value) => "string-short";
    public static string Pair(string label, long value) => "string-long";
    public static string Pair(int label, short value) => "int-short";

    public static string Single(byte value) => Pick(value);
    public static string Two(byte value) => Pair("row", value);
    public static string Member(Receiver receiver, byte value) => receiver.Choose(value);
    public static void Main() => System.Console.WriteLine($"{Single(1)} {Two(1)} {Member(new Receiver(), 1)}");
}

public sealed class Receiver
{
    public string Choose(short value) => "member-short";
    public string Choose(long value) => "member-long";
}
