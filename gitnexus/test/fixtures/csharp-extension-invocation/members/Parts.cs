namespace Members
{
    public partial class First
    {
        // C# member lookup (spec 12.5) removes members that cannot be invoked before it applies hiding,
        // so this declaration does not hide the inherited delegate: Roslyn binds d.Go() in Calls.cs to Base.Go.
        public new Widget Go { get; }
        public new Widget Method { get; }
        public void InFamily(First d) => d.Family();
    }
    public partial class Second : Base { }
    public partial class Both : Base { }
    public partial class Generic<T> { public new class Go { } }
    public partial class Outer
    {
        public partial class Nested { public new Widget Go { get; } }
    }
    public partial struct Item { void IItem.Explicit() => System.Console.WriteLine("Item.IItem.Explicit"); }
    public static class Ext
    {
        public static void Stay(this First d) => System.Console.WriteLine("Ext.Stay");
        public static void Go(this Base d) => System.Console.WriteLine("Ext.Go");
        public static void Method(this First d, string s) => System.Console.WriteLine("Ext.Method");
        public static void Secret(this First d) => System.Console.WriteLine("Ext.Secret");
        public static void Family(this First d) => System.Console.WriteLine("Ext.Family");
        public static void Shared(this First d) => System.Console.WriteLine("Ext.Shared");
        public static void Signal(this Base b) => System.Console.WriteLine("Ext.Signal");
        public static void Explicit(this IItem i) => System.Console.WriteLine("Ext.Explicit");
        public static void Mark(this IItem i) => System.Console.WriteLine("Ext.Mark");
    }
}
