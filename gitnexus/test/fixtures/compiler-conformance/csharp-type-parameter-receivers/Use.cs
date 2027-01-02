public interface I { static abstract void Run(); }
public class T { public static void Run() {} }
public class Use {
    public static void Scoped<T>() where T : I { T.Run(); }
    public static void Plain() { T.Run(); }
}
