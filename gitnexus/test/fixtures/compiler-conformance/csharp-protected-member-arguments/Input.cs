public class Base {
    protected static int Count;
    protected int Number { get; }
    protected int Field;
    protected int Value() => 1;
}
public class Middle : Base { }
public class Derived : Middle {
    public int Pick(int n) => 1;
    public int Pick(string text) => 2;
    public int Implicit() => Pick(Number);
    public int Explicit() => Pick(this.Number);
    public int Member() => Pick(Field);
    public int Method() => Pick(Value());
    public int Qualified(Derived d) => Pick(d.Number);
    public int ThroughBase() => Pick(base.Number);
    public int StaticMember() => Pick(Count);
    public int StaticType() => Pick(Base.Count);
    public int Subtype(Child child) => Pick(child.Field);
}
public class Child : Derived { }
