public class Sink {
    public int Choose(in int x) => 10;
    public int Choose(int x) => 11;
    public int ByRef(in long x) => 12;
    public int ByRef(double x) => 13;
    public int One(out int x) { x = 1; return x; }
    public int One(string value) => 4;
    public int Read(in int x) => 1;
    public int Read(long x) => 2;
    public int Take(ref int x) => 3;
    public int Take(object x) => 4;
    public int Alter(ref readonly int x) => 5;
    public int Alter(object x) => 6;
}
public class Calls {
    public int ValueTie(Sink s, int x) => s.Choose(x);
    public int InTie(Sink s, int x) => s.Choose(in x);
    public int Converted(Sink s, int x) => s.ByRef(x);
    public int WrittenOut(Sink s, out int x) => s.One(out x);
    public int InvalidOut(Sink s, int x) => s.Read(out x);
    public int WrongLong(Sink s, long x) => s.Read(in x);
    public int ByIn(Sink s, int x) => s.Read(in x);
    public int ByDefault(Sink s, int x) => s.Read(x);
    public int ByLiteral(Sink s) => s.Read(7);
    public int WrittenRef(Sink s, int x) => s.Take(ref x);
    public int ByValue(Sink s, int x) => s.Take(x);
    public int ByReadonly(Sink s, int x) => s.Alter(in x);
    public int ByOmission(Sink s, int x) => s.Alter(x);
}
