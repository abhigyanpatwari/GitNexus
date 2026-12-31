public interface IReadable {
    string Read() => "read";
    string Title => "title";
    string Open(string value) => "IReadable.Open";
}

public class Receiver : IReadable {
    private string Hidden(string value) => "Receiver.Hidden";
    string HiddenDefault(string value) => "Receiver.HiddenDefault";
    public string Relay(int value) => "Receiver.Relay";
    public string cInside() => this.Hidden("inside");
    public string cInsideDefault() => this.HiddenDefault("inside");
}

public static class Extensions {
    public static string Hidden(this Receiver self, string value) => "Extensions.Hidden";
    public static string HiddenDefault(this Receiver self, string value) => "Extensions.HiddenDefault";
    public static string Open(this IReadable self, string value) => "Extensions.Open";
    public static string Relay(this Receiver self, string value) => "Extensions.Relay";
}

public class Program {
    public static string Select(string x) => "string";
    public static string Select(object x) => "object";
    public string cOpen(IReadable r) => Program.Select(r.Read());
    public string cTitle(IReadable r) => Program.Select(r.Title);
    string Text() => "text";
    int Count() => 3;
    string Word => "property";
    readonly string Code = "field";

    public string cHidden(Receiver r) => r.Hidden(Text());
    public string cDefaultPrivate(Receiver r) => r.HiddenDefault(Text());
    public string cInterface(IReadable r) => r.Open(Text());
    public string cMethod(Receiver r) => r.Relay(Text());
    public string cProperty(Receiver r) => r.Relay(Word);
    public string cField(Receiver r) => r.Relay(Code);
    public string cInt(Receiver r) => r.Relay(Count());

    public static void Main() {
        var p = new Program();
        var r = new Receiver();
        System.Console.WriteLine("cOpen " + p.cOpen(r));
        System.Console.WriteLine("cTitle " + p.cTitle(r));
        System.Console.WriteLine("cInside " + r.cInside());
        System.Console.WriteLine("cInsideDefault " + r.cInsideDefault());
        System.Console.WriteLine("cHidden " + p.cHidden(r));
        System.Console.WriteLine("cDefaultPrivate " + p.cDefaultPrivate(r));
        System.Console.WriteLine("cInterface " + p.cInterface(r));
        System.Console.WriteLine("cMethod " + p.cMethod(r));
        System.Console.WriteLine("cProperty " + p.cProperty(r));
        System.Console.WriteLine("cField " + p.cField(r));
        System.Console.WriteLine("cInt " + p.cInt(r));
    }
}
