class Rejected {
    int WrongReceiverRank(Child[] a) => a.Grid();
    int NoArrayBoxing(int[] a) => a.Names();
    public static void NullableValueArray(Receiver r, int?[] a) => r.NullableElements(a);
    public static void NullableValueRef(Receiver r, ref int?[] values) => r.RefValues(ref values);
    public static void ReadonlyForward(Receiver r, in int a) => r.Forward(out a);
    void WrongRank(Receiver r, string[,] a) => r.Exact(a);
    void WrongElement(Receiver r, int[] a) => r.Exact(a);
}
namespace Shadow {
    namespace System { public class Object {} public class Array {} }
    public static class Extensions {
        public static int Shadowed(this Receiver r, System.Object[] values) => values.Length;
        public static int ShadowedArray(Receiver r, string[] a) => r.Shadowed(a);
        public static int LocalBase(this System.Array a) => 0;
        public static int ShadowedBase(string[] a) => a.LocalBase();
    }
}
