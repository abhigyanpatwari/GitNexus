using System;
public class Receiver { }
public struct Value { }
public record struct Point;
public record Label;
public ref struct RefValue { }
public static class Ext {
    public static void Box(this Receiver r, object value) => Console.WriteLine(value.GetType());
}
public class Calls {
    public static void StructBox(Receiver r, Value v) => r.Box(v);
    public static void RecordStructBox(Receiver r, Point v) => r.Box(v);
    public static void RecordClassObject(Receiver r, Label v) => r.Box(v);
    public static void Main() {
        var r = new Receiver();
        StructBox(r, default); RecordStructBox(r, default); RecordClassObject(r, new Label());
    }
}
