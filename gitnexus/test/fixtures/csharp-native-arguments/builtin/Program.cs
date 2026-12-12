using System;
class Service {
    public string NullableNative(nint? n) => "instance:nullable";
    public string Native(nint n) => "instance:nint";
    public string NativeU(nuint n) => "instance:nuint";
    public string Prefer(nint n) => "nint";
    public string Prefer(object n) => "object";
}
static class Ext {
    public static string NullableNative(this Service s, int n) => "extension:int";
    public static string Native(this Service s, string a) => "extension:string";
    public static string NativeU(this Service s, float a) => "extension:float";
}
class Host {
    public string cNullableNative(Service s) => s.NullableNative(1);
    public string cNative(Service s) => s.Native("x");
    public string cNativeU(Service s) => s.NativeU(1f);
    // Roslyn runs Prefer(nint): char converts implicitly to nint, and nint is a better target
    // than object. The ranker cannot prove the native name here, so no edge is recorded.
    public string cNativeChar(Service s) => s.Prefer('a');
    static void Main() {
        Console.WriteLine("cUnrelated " + NativeProof.Proof.cUnrelated(new NativeProof.Innocent()));
        var c = new Host(); var s = new Service();
        Console.WriteLine("cNative "+c.cNative(s));
        Console.WriteLine("cNativeU "+c.cNativeU(s));
        Console.WriteLine("cNativeChar "+c.cNativeChar(s));
        Console.WriteLine("cAlias "+Separate.More.cAlias(new Separate.AliasReceiver()));
        Console.WriteLine("cInherited "+Separate.More.cInherited(new Separate.Derived()));
    }
}
