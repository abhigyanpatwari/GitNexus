public class C {
    public void F<T>(T v) where T : class {}
    public void G<T>(T v) where T : struct {}
    public void H<T>(T v) {}
    public static void Static<T>(T v) where T : class {}

    public void RefNull() => F<object>(null);
    public void RefDefault() => this.F<string>(default);
    public void ValueDefault(C other) => other.G<int>(default);
    public void Nullable() => H<int?>(null);
    public void Text() => H<string>("s");
    public static void Reference() => C.Static<object>(null);

    public void BadConstraint() => this.F<int>(default);
    public void BadNull() => G<int>(null);
    public void BadInfer() => F(null);
    public void BadDefault() => H(default);
    public void BadArgument() => H<int>("s");
    public static void BadStatic() => C.Static<int>(default);
}
public class Derived : C {
    public void Inherited() => base.F<string>(null);
}
