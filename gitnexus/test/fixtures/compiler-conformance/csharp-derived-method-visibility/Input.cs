public class Parent {
    public int Hit(int x) => 1;
    public int Hit(string x) => 2;
}
public class Derived : Parent {
    private new int Hit(int x) => 3;
    private int Hit(object x) => 4;
    public int Inside() => Hit(2);
}
public class Hidden : Parent {
    private new int Hit(int x) => 7;
}
public class Calls {
    public int SameSignature(Hidden d) => d.Hit(4);
    public int Outside(Derived d) => d.Hit(4);
    public int Other(Derived d) => d.Hit("text");
}
