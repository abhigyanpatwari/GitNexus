using System;
public class Base { public Action F = () => Console.WriteLine("Base.F"); }
public class Value { }
// Nested types, scalar properties and fields named F do not hide Base.F: member lookup drops members
// that cannot be invoked before hiding is applied (spec 12.5), and Roslyn binds each d.F() to the delegate.
public partial class Generic<T> : Base { }
public partial class Generic<T> { public new class F { } }
public partial class Outer
{
    public partial class Nested : Base { }
    public partial class Nested { public new Value F { get; } }
    public void FromNested(Nested d) => d.F();
}
public partial class Late { public new int F; }
public partial class Late : Base { }
public partial class Repeated : Base { }
public partial class Repeated : Base { public new const int F = 0; }
public class Named {
    public Action<int> Put = x => Console.WriteLine("Named.Put " + x);
    public Func<int, int> Get = x => x;
}
public static class Ext {
    public static void Put(this Named d, int arg1) => Console.WriteLine("Ext.Put");
    public static int Get(this Named d, int arg1) => -1;
    public static void F(this object d) => Console.WriteLine("Ext.F"); }
public static class Calls
{
    public static void ActionName(Named d) => d.Put(obj: 7);
    public static int FuncName(Named d) => d.Get(arg: 5);
    public static void FromGeneric(Generic<int> d) => d.F();
    public static void LateBase(Late d) => d.F();
    public static void RepeatedBase(Repeated d) => d.F();
    public static void Main() {
        FromGeneric(new Generic<int>()); new Outer().FromNested(new Outer.Nested());
        ActionName(new Named()); Console.WriteLine("Named.Get " + FuncName(new Named()));
        LateBase(new Late()); RepeatedBase(new Repeated());
    }
}
