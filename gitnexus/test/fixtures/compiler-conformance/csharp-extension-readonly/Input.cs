public struct Store { public int Value; }

public static class Tools {
    public static int Read(this Store store, ref readonly int value) => value;
    public static int View(this ref readonly Store store) => store.Value;
}

public class Calls {
    public int ByRef(Store store, int x) => store.Read(ref x);
    public int ByIn(Store store, int x) => store.Read(in x);
    public int ByValue(Store store, int x) => store.Read(x);
    public int ByLiteral(Store store) => store.Read(4);
    public int ByReadonly(Store store, in int x) => store.Read(in x);
    public int OnWritable(Store store) => store.View();
    public int OnReadonly(in Store store) => store.View();
    public int InvalidOut(Store store, out int x) => store.Read(out x);
    public int InvalidType(Store store, long x) => store.Read(in x);
}
