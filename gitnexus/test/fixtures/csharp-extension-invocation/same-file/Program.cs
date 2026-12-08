using System;

namespace Probe
{
    public class Widget { }
    public class Base
    {
        public Action Go = () => Console.WriteLine("Base.Go delegate");
        public Action Stay = () => Console.WriteLine("Base.Stay delegate");
    }
    public partial class D : Base { }
    public partial class D { public new Widget Go { get; } }
    public static class Ext
    {
        public static void Go(this D d) => Console.WriteLine("Ext.Go");
        public static void Stay(this D d) => Console.WriteLine("Ext.Stay");
    }
    public static class Calls
    {
        public static void PartialHides(D d) => d.Go();
        public static void BaseDelegateKept(D d) => d.Stay();
        public static void Main() { var d = new D(); PartialHides(d); BaseDelegateKept(d); }
    }
}
