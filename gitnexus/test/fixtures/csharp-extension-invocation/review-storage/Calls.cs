public class StorageCalls {
    const long Large = 4_294_967_296L;
    public string SuffixedLong(Ticket x) => x.Wide(Large);
    static int mutable;
    static readonly int frozen = 1;
    public string Typed(Ticket x) { int value = 0; return x.Passing(ref value); }
    public string Inferred(Ticket x) { var value = 0; return x.Passing(ref value); }
    public string Copied(Ticket x, int seed) { var value = seed; return x.Passing(ref value); }
    public string RefAlias(Ticket x) { ref int value = ref mutable; return x.Passing(ref value); }
    public string OutLocal(Ticket x) { int value; return x.Write(out value); }
    public string InLocal(Ticket x) { int value = 0; return x.Read(in value); }
    public string InReadonly(Ticket x, in int value) => x.Read(in value);
    public string InReadonlyField(Ticket x) => x.Read(in frozen);
    public string InReadonlyAlias(Ticket x) { ref readonly int value = ref frozen; return x.Read(in value); }
    public string ByValue(Ticket x, int value) => x.Passing(value);
    public string RefField(Ticket x) => x.Passing(ref mutable);
    public string RefParameter(Ticket x, ref int value) => x.Passing(ref value);
    public string OutParameter(Ticket x, out int value) => x.Write(out value);
    public string ValueParameter(Ticket x, int value) => x.Passing(ref value);
    public string ShadowReadonlyField(Ticket x) { int frozen = 0; return x.Passing(ref frozen); }
    public string LocalReceiver() { Stamp value = new Stamp(); return value.Step(); }
}
