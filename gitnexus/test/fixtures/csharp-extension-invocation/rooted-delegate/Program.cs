using System;
public class Receiver
{
    public global::Action Unbound;
    public global::System.Action Known;
}
public static class Extensions
{
    public static void Unbound(this Receiver r) { }
    public static void Known(this Receiver r) { }
}
public static class Calls
{
    public static void MissingType(Receiver r) => r.Unbound();
    public static void FrameworkType(Receiver r) => r.Known();
}
