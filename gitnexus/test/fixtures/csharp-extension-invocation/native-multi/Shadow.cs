namespace Numbers;
public struct @nint {
    public static implicit operator @nint(int value) => new @nint();
}
public class NativeReceiver {
    public string Choose(nint a, string b) => "instance";
}
public static class NativeExtensions {
    public static string Choose(this NativeReceiver r, int a, int b) => "extension";
    public static string Reordered(NativeReceiver r) => r.Choose(b: 2, a: 1);
    public static string InOrder(NativeReceiver r) => r.Choose(a: 1, b: 2);
    public static string Mixed(NativeReceiver r) => r.Choose(1, b: 2);
}
