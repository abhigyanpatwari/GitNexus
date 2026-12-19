public class Sink {
    public static int StaticRead(in int x) => 2;
    public static int StaticRead(long x) => 3;
    public int Check(in System.Int32 x) => 1;
    public int Check(long x) => 2;
    public int Choose(in int? x) => 1;
    public int Choose(object x) => 2;
    public int Pair(int x, ref int b) => b;
    public int Pair(long x, int b) => b;
    public int StaticValue(int x) => StaticRead(x);
    public int InForward(int x) => StaticRead(in x);
}
public class Calls {
    public int Written(Sink s, int v) => s.Check(in v);
    public int Qualified(Sink s, int v) => s.Check(v);
    public int ByName(Sink s, int v) => s.Check(x: in v);
    public int NamedArg(Sink s, int v) => s.Check(x: v);
    public int Nullable(Sink s,int? v) => s.Choose(v);
    public int Numeric(Sink s,int v) => s.Choose(v);
    public int PairArgument(Sink s,int v) => s.Pair(1,ref v);
    public int PairValue(Sink s,int v) => s.Pair(1,v);
    public int Two(int i) => Sink.StaticRead(i);
}
