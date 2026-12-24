public class Service {
    public int Pick(int number) => 1;
    public int Pick(long number) => 2;
    public int Pick(string value) => 3;
    public int Accept(nint value) => 4;
}
public static class Extras {
    public static int Accept(this Service service, string name) => 5;
}
