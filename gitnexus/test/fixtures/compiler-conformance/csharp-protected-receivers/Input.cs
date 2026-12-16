public class Base {
  protected int Decode(int name) => name;
  protected internal int Shared(int name) => name;
  protected static int Static(int name) => name;
}
public class Sibling : Base {}
public class Further : Derived {}
public class Derived : Base {
  public int Illegal(Base b, int value) => b.Decode(name: value);
  public int Literal(Base b) => b.Decode(name: 42);
  public int Positional(Base b, int value) => b.Decode(value);
  public int Other(Sibling s) => s.Decode(4);
  public int Legal(Derived d) => d.Decode(name: 1);
  public int Deeper(Further f) => f.Decode(2);
  public int ByBase() => base.Decode(name: 3);
  public int ByThis() => this.Decode(name: 4);
  public int ByImplicit() => Decode(5);
  public int ByAssembly(Base b) => b.Shared(name: 6);
  public int ByStatic() => Base.Static(name: 7);
}
