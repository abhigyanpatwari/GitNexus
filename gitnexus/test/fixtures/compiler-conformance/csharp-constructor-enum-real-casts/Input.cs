public enum E { A, B }
public class N {
 public N(E e) {}
 public N(float f) {}
 public N(double d) {}
 public N(decimal m) {}
}
public class Use {
 public N A(E e) => new N((float)e);
 public N B(E e) => new N((double)e);
 public N C(E e) => new N((decimal)e);
 public N D(float e) => new N((E)e);
 public N E1(double e) => new N((E)e);
 public N F(decimal e) => new N((E)e);
}
