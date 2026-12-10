using System;
public class nint {
    public static implicit operator string(nint source) => "outgoing";
}
public class Receiver {
    public string Named(int x) => "Receiver.Named";
    public string Native(nint value) => "Receiver.Native";
}
public static class Extensions {
    public static string Named(this Receiver target, string x) => "Extensions.Named";
    public static string Native(this Receiver target, string value) => "Extensions.Native";
}
public static class Calls {
    public static string NoConversion(Receiver value) => value.Native("text");
    public static string NamedText(Receiver value) => value.Named(x: "text");
    public static string NamedNumber(Receiver value) => value.Named(x: 1);
    public static void Main() {
        var value = new Receiver();
        Console.WriteLine(NoConversion(value));
        Console.WriteLine(NamedText(value));
        Console.WriteLine(NamedNumber(value));
    }
}
