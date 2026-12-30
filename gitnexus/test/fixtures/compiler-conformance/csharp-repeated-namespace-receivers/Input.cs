using A.B;
namespace A.B {
 public class A { public class B { public class Model { } } }
 public class Model { }
 public static class Picks {
  public static int Value(this global::A.B.Model x) => 1;
  public static int Value(this global::A.B.A.B.Model x) => 2;
 }
}
public class Calls {
 public int Short(global::A.B.Model x) => x.Value();
 public int Long(global::A.B.A.B.Model x) => x.Value();
}
