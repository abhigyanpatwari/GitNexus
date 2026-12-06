static class Program
{
    static void Pick(nint n) {}
    static void Pick(int? n) {}
    static void cNativeAmbiguous() => Pick(1);
    static void Main() => cNativeAmbiguous();
}
