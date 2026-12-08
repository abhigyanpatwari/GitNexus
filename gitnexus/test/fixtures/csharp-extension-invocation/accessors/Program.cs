using System;
public class Base {
    public Action Restricted { private get; set; } = () => Console.WriteLine("Base.Restricted");
    public Action WriteOnly { set {} }
    public void OwnRead(Base b) => b.Restricted();
}
public partial class D : Base { }
public partial class D { }
public static class Ext {
    public static void Restricted(this D d) => Console.WriteLine("Ext.Restricted");
    public static void WriteOnly(this D d) => Console.WriteLine("Ext.WriteOnly");
}
public class Calls {
    public void PrivateGetter(D d) => d.Restricted();
    public void MissingGetter(D d) => d.WriteOnly();
    public static void Main() {
        var c = new Calls(); var d = new D(); c.PrivateGetter(d); c.MissingGetter(d);
    }
}
