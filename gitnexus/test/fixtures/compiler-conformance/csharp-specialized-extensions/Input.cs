public class Store<T> { }
public class Model { }
public class Pair<T, U> { }

public static class Tools {
    public static int Ext<T>(this Store<T> store) => 1;
    public static T Read<T>(this Store<T> store, T value) => value;
    public static int Constrained<T>(this Store<T> store) where T : struct => 2;
    public static int PairValue<T, U>(this Pair<T, U> pair) => 3;
}

public class Calls {
    public int Numbers(Store<int> store) => store.Ext();
    public int Text(Store<string> store) => store.Ext();
    public int Written(Store<int> store) => store.Ext<int>();
    public int Mismatch(Store<int> store) => store.Ext<string>();
    public int Inferred(Store<int> store) => store.Read(4);
    public int Incompatible(Store<int> store) => store.Read("text");
    public int Allowed(Store<int> store) => store.Constrained();
    public int Excluded(Store<string> store) => store.Constrained();
    public int Named(Store<Model> store) => store.Ext();
    public int Qualified(Store<global::Model> store) => store.Ext();
    public int Open<U>(Store<U> store) => store.Ext();
    public int Explicit(Store<Model> store) => store.Ext<Model>();
    public int Two(Pair<int, string> pair) => pair.PairValue();
    public int WrongOrder(Pair<int, string> pair) => pair.PairValue<string, int>();
}
