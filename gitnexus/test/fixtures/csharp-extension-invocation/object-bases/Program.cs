using System;
public interface IMark { }
public class Lower : object { }
public class Qualified : System.Object { }
public class Global : global::System.Object { }
public class Imported : Object { }
public class Mixed : System.Object, IMark { }
public class Deep : Qualified { }
public class Plain { }
namespace Shadow {
    public class Object { }
    public class Child : Object { }
    public static class ShadowExt { public static string Pick(this Child c) => "shadow"; }
    public static class ShadowCalls { public static string Run(Child c) => c.Pick(); }
}
public static class Ext {
    public static string Pick(this Lower p) => "lower";
    public static string Pick(this Qualified p) => "qualified";
    public static string Pick(this Global p) => "global";
    public static string Pick(this Imported p) => "imported";
    public static string Pick(this Mixed p) => "mixed";
    public static string Plain(this Plain p, int x) => "plain";
}
public static class Calls {
    public static string FromLower(Lower x) => x.Pick();
    public static string FromQualified(Qualified x) => x.Pick();
    public static string FromGlobal(Global x) => x.Pick();
    public static string FromImported(Imported x) => x.Pick();
    public static string FromMixed(Mixed x) => x.Pick();
    public static string FromDeep(Deep x) => x.Pick();
    public static string Wrong(Qualified x) => x.Plain(1);
    public static void Main() => Console.WriteLine(Shadow.ShadowCalls.Run(new Shadow.Child()));
}
