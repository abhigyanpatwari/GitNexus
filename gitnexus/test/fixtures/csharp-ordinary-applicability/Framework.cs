using System;
public class Factory { public string Make() => "local"; }
public static class FactoryCalls {
    public static object? Reflection() => Activator.CreateInstance(typeof(Factory));
    public static string Local(Factory factory) => factory.Make();
}
