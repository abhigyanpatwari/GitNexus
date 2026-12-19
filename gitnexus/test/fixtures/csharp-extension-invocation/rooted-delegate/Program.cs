using System;
public class Receiver
{
    // Deliberate CS0400 control. A using directive cannot supply a global alias.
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
