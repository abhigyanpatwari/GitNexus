public struct Shift { }

public class Program {
    static void Pick(uint value, bool flag) { }
    static void Pick(Shift value, object flag) { }

    public static void Rejected() => Pick(5U, 7);
    public static void Main() => Rejected();
}
