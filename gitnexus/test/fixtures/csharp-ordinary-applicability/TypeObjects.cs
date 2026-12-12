using System;
using Reflected = System.Type;
public class Factory { }
public class Report {
    public static string Describe(Type value) => "type";
    public static string ViaAlias(Reflected value) => "alias";
    public static string Global(global::System.Type? value) => "global";
    public static string Box(object value) => "object";
    public static string Source() => Describe(typeof(Factory));
    public static string Builtin() => ViaAlias(typeof(int));
    public static string Open<T>() => Global(typeof(T));
    public static string Boxed() => Box(typeof(void));
    public static string ExternalFile() => Describe(typeof(PublishedType));
    public static string Assembly() => Global(typeof(AssemblyType));
}
