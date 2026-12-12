using System;
class nint { public static implicit operator nint(string s) => new nint(); }
class Service {
    public string Native(nint n) => "instance:nint";
}
static class Ext {
    public static string Native(this Service s, string a) => "extension:string";
}
class Host {
    public string cNative(Service s) => s.Native("x");
    static void Main() => Console.WriteLine("cNative "+new Host().cNative(new Service()));
}
