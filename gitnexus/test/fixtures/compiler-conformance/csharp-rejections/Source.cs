partial class Stamp { public Stamp(int value) { } }
partial class Stamp { }
static class Extensions {
    public static int Inspect(this System.ICloneable values) => 1;
    public static int Inspect(this System.Collections.IEnumerable values) => 2;
}
class Caller {
    public string Read(string value) => "short";
    public string Read(System.Exception value) => "unsigned";
    Stamp Bad() => new Stamp("invalid");
    Stamp WrongName() => new Stamp(other: 42);
    string Ambiguous(Caller x) => x.Read(null);
    int Incomparable(int[] values) => values.Inspect();
    int Numeric(float value) => 1;
    int Numeric(double value) => 2;
    int Numeric(decimal value) => 3;
    int NoBest(ulong value) => Numeric(value);
}
