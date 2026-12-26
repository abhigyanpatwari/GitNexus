public class Client {
    public void Pick(int value) {}
    public void Pick(string value) {}
    public void Method(Base b) => Pick(b.Shared());
    public void Count(Base b) => Pick(b.Count);
    public void Visible(Base b) => Pick(b.Key);
}

public class Derived : Base {
    public void Pick(int value) {}
    public void Pick(string value) {}
    public void Secondary(Base b) => Pick(b.Shared());
}
