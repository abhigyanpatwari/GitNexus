class Rejected {
    public static void NullableValueArray(Receiver r, int?[] a) => r.NullableElements(a);
    public static void NullableValueRef(Receiver r, ref int?[] values) => r.RefValues(ref values);
    public static void ReadonlyForward(Receiver r, in int a) => r.Forward(out a);
    void WrongRank(Receiver r, string[,] a) => r.Exact(a);
    void WrongElement(Receiver r, int[] a) => r.Exact(a);
}
