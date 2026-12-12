namespace FieldDispatch;

public sealed class Rejected {
    private readonly Holder holder = new();
    public string Wrong() => this.holder.Target.Put("x");
    public string Name() => this.holder.Target.Put(missing: 1);
    public string Mode(int value) => this.holder.Target.Put(ref value);
    public string Hidden() => this.holder.Hidden.Put(1);
    public string Static() => this.holder.StaticTarget.Put(1);
    public string InstanceMember() => Holder.Target.Put(1);
    public static string StaticThis() => this.holder.Target.Put(1);
    public string Shadow(Holder Holder) => Holder.StaticTarget.Put(1);
    public string DifferentShadow(Envelope Holder) => Holder.StaticTarget.Put(1);
    public string BadRoot() => absent.Target.Put(1);
    public string Missing(Envelope other) => other.Unknown.Target.Put(1);
}
