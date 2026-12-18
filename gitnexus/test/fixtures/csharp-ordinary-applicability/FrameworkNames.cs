using System;
public class Factory {
    public string Make() => "local";
    public static string CreateInstance(Type type) => "source";
}
public static class FactoryCalls {
    public static object? Reflection() => Activator.CreateInstance(typeof(Factory));
    public static string Source() => Factory.CreateInstance(typeof(Factory));
    public static string Local(Factory factory) => factory.Make();
    public static void Main() => Console.WriteLine(Reflection() + " " + Source() + " " + Local(new Factory()));
}
