using static Shelf;
public class Parent { }
public class Child : Parent { }
public static class Shelf {
    public class Forward<T,U> where T : U { public Forward() { } }
    public class Reverse<U,T> where T : U { public Reverse() { } }
}
public class Use {
    public object Derived() => new Forward<Child,Parent>();
    public object ReverseOrder() => new Reverse<Parent,Child>();
    public object Identity() => new Forward<string,string>();
    public object Boxed() => new Forward<int,object>();
}
