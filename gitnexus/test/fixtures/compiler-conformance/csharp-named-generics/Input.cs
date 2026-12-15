class Client {
    public int M<T>(T value) => 1;
    public int M(int x) => 2;
    public int Self() => M(x: 1);
}
class Factory {
    public static int M<T>(T value) => 1;
    public static int M(int x) => 2;
    public static int Self() => M(x: 1);
}
class Calls {
    public int Instance(Client c) => c.M(x: 1);
    public int Direct() => Factory.M(x: 1);
}
class Utf8 {
    public static int Write<T>(System.ReadOnlySpan<byte> bytes, T value) => 1;
    public static int Write(System.ReadOnlySpan<byte> bytes, int x) => 2;
    public static int Named() => Write("hi"u8, x: 1);
}
