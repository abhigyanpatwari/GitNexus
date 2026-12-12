public class StorageRejected {
    static int mutable;
    static readonly int frozen = 1;
    public string Constant(Ticket x) { const int value = 0; return x.Passing(ref value); }
    public string ReadonlyAlias(Ticket x) { ref readonly int value = ref mutable; return x.Passing(ref value); }
    public string RefReadonlyField(Ticket x) => x.Passing(ref frozen);
    public string RefReadonlyParameter(Ticket x, in int value) => x.Passing(ref value);
    public string ShadowField(Ticket x) { const int mutable = 0; return x.Passing(ref mutable); }
    public string ShadowParameter(Ticket x, in int mutable) => x.Passing(ref mutable);
    public string WrongType(Ticket x) { long mutable = 0; return x.Passing(ref mutable); }
    public string Unassigned(Ticket x) { int value; return x.Passing(ref value); }
}
