namespace Lookup;
public class Base { public string Go(int n) => "base"; }
public class Derived : Base {
    private new string Go(int n) => "private";
    private string Mark() => "private-mark";
    public string Own() => this.Go(1);
}
public static class Extensions {
    public static string Go(this Derived d, int n) => "extension-go";
    public static string Mark(this Derived d) => "extension-mark";
}
public static class Calls {
    public static string Outside(Derived d) => d.Go(1);
    public static string OnlyExtension(Derived d) => d.Mark();
    public static void Main() { var d = new Derived(); System.Console.WriteLine(Outside(d) + " " + d.Own() + " " + OnlyExtension(d)); }
}
