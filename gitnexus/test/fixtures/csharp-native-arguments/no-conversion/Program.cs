using System;
public class nint { }
public class Receiver {
    public string Native(nint value) => "Receiver.Native";
}
public static class Extensions {
    public static string Native(this Receiver target, string value) => "Extensions.Native";
}
public static class Calls {
    public static string NoConversion(Receiver value) => value.Native("text");
    public static void Main() => Console.WriteLine(NoConversion(new Receiver()));
}
