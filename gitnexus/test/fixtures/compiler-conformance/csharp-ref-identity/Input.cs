public class Target
{
    public Target(int value) {}
    public Target(ref readonly int value) {}
}

public class Calls
{
    public Target ByValue(int value) => new Target(value);
    public Target ByRef(int value) => new Target(ref value);
    public Target ByIn(int value) => new Target(in value);
}
