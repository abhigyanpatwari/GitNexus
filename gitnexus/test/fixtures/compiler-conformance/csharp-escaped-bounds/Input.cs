public class Bound {}
public class R {}
public static class Extensions { public static int Use(this R r, Bound other) => 1; }
public class Store<@T> where T : Bound {
    public int ByClass(R r, T x) => r.Use(x);
    public int ByMethod<U>(R r, U x) where @U : Bound => r.Use(x);
    public int Escaped<V>(R r, V x) where \u0056 : Bound => r.Use(x);
}
