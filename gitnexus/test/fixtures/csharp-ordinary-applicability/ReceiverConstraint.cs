public class Store<T> where T : class {
  public Store<T> Next => this;
  public string Zero() => "zero";
  public string Pair(int a, int b) => "pair";
  public string Infer<A>(A a) => "infer";
  public string Select(int value) => "int";
  public string Select(string value) => "string";
  public System.Func<string> Field = () => "field";
}
public static class Extensions {
  public static string Ext<T>(this Store<T> value) where T : class => "extension";
}

public interface ITagged {}
public class Tagged : ITagged {}
public class Untagged {}
public class TaggedBox<T> where T : class, ITagged {
  public string Use(T value) => "ok";
}
