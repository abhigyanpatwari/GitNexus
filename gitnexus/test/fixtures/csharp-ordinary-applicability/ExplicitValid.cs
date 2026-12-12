public class BaseGeneric {
    protected string Mark<T>(int value) where T : class => "mark";
}
public class GenericCalls : BaseGeneric {
    public string Bare() => Mark<string>(1);
    public string Self() => this.Mark<string>(1);
    public string Base() => base.Mark<string>(1);
    public string Peer(GenericCalls peer) => peer.Mark<string>(1);
    public string? Conditional(GenericCalls? peer) => peer?.Mark<string>(1);
    public static string Static<T>(T value) => "static";
    public static string Qualified() => GenericCalls.Static<int>(1);
}
