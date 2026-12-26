public enum Flag : short { Ready }
public class ValueOnly<@T> where T : struct { public void Put(T x) { } }
public class RefOnly<U> where @U : class { public void Put(U x) { } }
public class Use {
    public void EnumArgument(ValueOnly<Flag> xs, Flag value) => xs.Put(value);
    public void Run<@V>(ValueOnly<V> xs, V x) where @V : struct => xs.Put(x);
    public void Read<W>(RefOnly<@W> xs, W x) where @W : class => xs.Put(x);
}
