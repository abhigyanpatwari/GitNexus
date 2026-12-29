using static Factory;

public static class Factory {
    public static string Text(int count = 1) => "";
    public static int Count(string prefix = "", int count = 1) => count;
    public static int Select(int count = 1) => count;
    public static string Select() => "";
    public static int Required(string text) => 0;
    public static string Required(bool flag = false) => "";
}

public class Box {
    public Box(int value) {}
    public Box(string value) {}
}

public class Caller {
    static string Optional(int count = 1) => "";
    static string Exact() => "";
    static int Exact(bool flag = true) => 1;
    public Box Imported() => new Box(Text());
    public Box Defaults() => new Box(Count());
    public Box FromExact() => new Box(Select());
    public Box WithDefault() => new Box(Required());
    public Box FromOptional() => new Box(Optional());
    public Box Build() => new Box(Exact());
}
