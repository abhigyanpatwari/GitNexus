public enum Shade : byte { Light, Dark }
public static class Extensions
{
    public static string Describe(this Shade shade) => "Extensions.Describe " + shade;
}
public static class Calls
{
    public static string EnumReceiver(Shade shade) => shade.Describe();
    public static void Main() => System.Console.WriteLine(EnumReceiver(Shade.Dark));
}
