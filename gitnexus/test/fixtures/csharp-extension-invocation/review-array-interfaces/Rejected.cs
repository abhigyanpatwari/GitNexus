namespace Local {
    public interface IEnumerable<T> {}
    public static class LocalExtensions {
        public static void LocalOnly(this IEnumerable<object> xs) {}
    }
    public class Invalid {
        public void Shadow(string[] xs) => xs.LocalOnly();
    }
}
