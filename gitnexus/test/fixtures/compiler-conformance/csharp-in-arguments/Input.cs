public class Box { }
public static class Reader
{
    public static int Read(this Box box, in int value) => value;
}
public class Client
{
    public int Omitted(Box x, int value) => x.Read(value);
    public int Written(Box x, int value) => x.Read(in value);
    public int Literal(Box x) => x.Read(17);
}
